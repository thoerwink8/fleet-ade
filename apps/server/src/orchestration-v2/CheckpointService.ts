import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  NodeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isGitImport, parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";
const REWIND_UNDO_REFS_PREFIX = "refs/t3/orchestration-v2/rewind-undo";
const ROOT_CHECKPOINT_SCOPE_NAME = "root";
// The provider turn waits on the baseline, so a workspace too slow for this starts without one.
// It bounds only the snapshot: waiting on the lock lets an in-flight capture finish the same ref.
const BASELINE_CAPTURE_BUDGET = "5 seconds";

export class CheckpointRootScopePrepareError extends Schema.TaggedError<CheckpointRootScopePrepareError>()(
  "CheckpointRootScopePrepareError",
  {
    threadId: ThreadId,
    runId: RunId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prepare root checkpoint scope for run ${this.runId}.`;
  }
}

export class CheckpointBaselineCaptureError extends Schema.TaggedError<CheckpointBaselineCaptureError>()(
  "CheckpointBaselineCaptureError",
  {
    scopeId: CheckpointScopeId,
    ordinalWithinScope: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint baseline ${this.ordinalWithinScope} for scope ${this.scopeId}.`;
  }
}

export class CheckpointCaptureError extends Schema.TaggedError<CheckpointCaptureError>()(
  "CheckpointCaptureError",
  {
    scopeId: CheckpointScopeId,
    parentCheckpointId: Schema.optional(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint for scope ${this.scopeId}.`;
  }
}

export class CheckpointRestoreError extends Schema.TaggedError<CheckpointRestoreError>()(
  "CheckpointRestoreError",
  {
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to restore checkpoint ${this.checkpointId} for scope ${this.scopeId}.`;
  }
}

export class CheckpointDeleteStaleRefsError extends Schema.TaggedError<CheckpointDeleteStaleRefsError>()(
  "CheckpointDeleteStaleRefsError",
  {
    scopeId: CheckpointScopeId,
    checkpointIds: Schema.Array(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to delete stale checkpoint refs for scope ${this.scopeId}.`;
  }
}

export class CheckpointRewindUndoError extends Schema.TaggedError<CheckpointRewindUndoError>()(
  "CheckpointRewindUndoError",
  {
    operation: Schema.Literals(["capture", "compare", "restore", "delete"]),
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the files kept to undo a rewind.`;
  }
}

export class CheckpointScopeRefsDeleteError extends Schema.TaggedError<CheckpointScopeRefsDeleteError>()(
  "CheckpointScopeRefsDeleteError",
  {
    scopeIds: Schema.Array(CheckpointScopeId),
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to delete the checkpoint refs of ${this.scopeIds.length} scope(s) in ${this.cwd}.`;
  }
}

export const CheckpointServiceV2Error = Schema.Union([
  CheckpointScopeRefsDeleteError,
  CheckpointRootScopePrepareError,
  CheckpointBaselineCaptureError,
  CheckpointCaptureError,
  CheckpointRestoreError,
  CheckpointDeleteStaleRefsError,
  CheckpointRewindUndoError,
]);
export type CheckpointServiceV2Error = typeof CheckpointServiceV2Error.Type;

const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);

export interface CheckpointServiceV2Shape {
  readonly prepareRootRunScope: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly cwd: string;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2CheckpointScope, CheckpointServiceV2Error>;
  readonly captureBaseline: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  readonly materializeBaselineCheckpoint: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
    /** The run materializing the baseline: its root node, and when it was requested. */
    readonly nodeId: NodeId;
    readonly capturedAt: DateTime.Utc;
    /** Records a missing checkpoint without touching git, for side chats sharing a parent's worktree. */
    readonly forceMissing?: boolean;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  readonly capture: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly runId: RunId | null;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly appRunOrdinal: number | null;
    readonly capturedAt: DateTime.Utc;
    readonly forceMissing?: boolean;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  readonly restore: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly checkpoint: OrchestrationV2Checkpoint;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  readonly deleteStaleRefs: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  /** Snapshots the workspace (uncommitted and untracked files too) before a rewind changes it. */
  readonly captureRewindUndoSnapshot: (input: {
    readonly scope: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">;
    readonly requestId: CommandId;
  }) => Effect.Effect<CheckpointRef, CheckpointServiceV2Error>;
  /** Whether the workspace files are exactly those of `ref`. */
  readonly workspaceMatches: (input: {
    readonly cwd: string;
    readonly ref: CheckpointRef;
  }) => Effect.Effect<boolean, CheckpointServiceV2Error>;
  readonly restoreRewindUndoSnapshot: (input: {
    readonly cwd: string;
    readonly ref: CheckpointRef;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  /** Deletes the snapshot of a rewind that finally failed. A missing ref is not an error. */
  readonly deleteRewindUndoSnapshot: (input: {
    readonly scope: Pick<OrchestrationV2CheckpointScope, "id" | "cwd">;
    readonly requestId: CommandId;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  /**
   * Deletes every checkpoint ref and rewind-undo snapshot ref of these scopes in one Git
   * transaction, and returns how many. No refs is not an error; a Git failure is.
   */
  readonly deleteScopeRefs: (input: {
    readonly cwd: string;
    readonly scopeIds: ReadonlyArray<CheckpointScopeId>;
  }) => Effect.Effect<number, CheckpointServiceV2Error>;
  /** Deletes refs a rewind kept for its undo. Missing refs are not an error. */
  readonly deleteRewindUndoRefs: (input: {
    readonly cwd: string;
    readonly refs: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
}

export class CheckpointServiceV2 extends Context.Service<
  CheckpointServiceV2,
  CheckpointServiceV2Shape
>()("t3/orchestration-v2/CheckpointService/CheckpointServiceV2") {}

export const checkpointRefForScopeOrdinal = Effect.fn("checkpointRefForScopeOrdinal")(
  function* (input: { readonly scopeId: CheckpointScopeId; readonly ordinalWithinScope: number }) {
    const crypto = yield* Digest.Digest;
    const digest = yield* crypto
      .digest(Digest.sha256, new TextEncoder().encode(input.scopeId))
      .pipe(Effect.orDie);
    const scopeKey = Hex.encode(digest).slice(0, 32);
    return CheckpointRef.make(
      `${CHECKPOINT_REFS_PREFIX}/${Base64Url.encode(scopeKey)}/ordinal/${input.ordinalWithinScope}`,
    );
  },
);

const sha256Key = Effect.fn("sha256Key")(function* (value: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(value))
    .pipe(Effect.orDie);
  return Hex.encode(digest).slice(0, 32);
});

/** One per rewind, keyed like the scope's checkpoint refs. */
const rewindUndoSnapshotRef = Effect.fn("rewindUndoSnapshotRef")(function* (input: {
  readonly scopeId: CheckpointScopeId;
  readonly requestId: CommandId;
}) {
  const scopeKey = yield* sha256Key(input.scopeId);
  const requestKey = yield* sha256Key(input.requestId);
  return CheckpointRef.make(
    `${REWIND_UNDO_REFS_PREFIX}/${Base64Url.encode(scopeKey)}/${requestKey}`,
  );
});

/** The ref directories holding everything one scope kept: its checkpoints and its undo snapshots. */
const scopeRefPrefixes = Effect.fn("scopeRefPrefixes")(function* (scopeId: CheckpointScopeId) {
  const scopeKey = Base64Url.encode(yield* sha256Key(scopeId));
  return [`${CHECKPOINT_REFS_PREFIX}/${scopeKey}`, `${REWIND_UNDO_REFS_PREFIX}/${scopeKey}`];
});

function checkpointIdForScopeOrdinal(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  input: {
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
  },
) {
  return idAllocator.allocate.checkpoint({
    checkpointScopeId: input.scopeId,
    name: String(input.ordinalWithinScope),
  });
}

const makeRootRunScope = Effect.fn("CheckpointService.makeRootRunScope")(function* (input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly cwd: string;
  readonly createdAt: DateTime.Utc;
}) {
  const scopeId = yield* input.idAllocator.allocate.checkpointScope({
    threadId: input.threadId,
    name: ROOT_CHECKPOINT_SCOPE_NAME,
  });
  return {
    id: scopeId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.rootNodeId,
    parentScopeId: null,
    providerThreadId: input.providerThreadId,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: input.cwd,
    createdAt: input.createdAt,
  } satisfies OrchestrationV2CheckpointScope;
});

function makeCheckpoint(input: {
  readonly id: CheckpointId;
  readonly scope: OrchestrationV2CheckpointScope;
  readonly runId: RunId | null;
  readonly nodeId: NodeId;
  readonly parentCheckpointId: CheckpointId | null;
  readonly ordinalWithinScope: number;
  readonly appRunOrdinal: number | null;
  readonly ref: CheckpointRef;
  readonly status: OrchestrationV2Checkpoint["status"];
  readonly files: OrchestrationV2Checkpoint["files"];
  readonly capturedAt: DateTime.Utc;
}): OrchestrationV2Checkpoint {
  return {
    id: input.id,
    threadId: input.scope.threadId,
    scopeId: input.scope.id,
    runId: input.runId,
    nodeId: input.nodeId,
    parentCheckpointId: input.parentCheckpointId,
    ordinalWithinScope: input.ordinalWithinScope,
    appRunOrdinal: input.appRunOrdinal,
    ref: input.ref,
    status: input.status,
    files: input.files,
    capturedAt: input.capturedAt,
  };
}

export const layer: Layer.Layer<
  CheckpointServiceV2,
  never,
  CheckpointStore.CheckpointStore | Digest.Digest | IdAllocator.IdAllocatorV2
> = Layer.effect(
  CheckpointServiceV2,
  Effect.gen(function* () {
    const checkpointStore = yield* CheckpointStore.CheckpointStore;
    const crypto = yield* Digest.Digest;
    const checkpointRefFor = (input: Parameters<typeof checkpointRefForScopeOrdinal>[0]) =>
      checkpointRefForScopeOrdinal(input).pipe(Effect.provideService(Digest.Digest, crypto));
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const workspaceLocks = yield* KeyedLock.make<string>();
    const withWorkspaceLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
      workspaceLocks.withLock(cwd, effect);

    // A failed probe is an operational error, not proof that the workspace has no repository.
    const probeRepository = (scope: OrchestrationV2CheckpointScope) =>
      checkpointStore.isGitRepository(scope.cwd).pipe(
        Effect.map((isRepository) =>
          isRepository ? ("repository" as const) : ("missing" as const),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration V2 checkpoint repository probe failed", {
            scopeId: scope.id,
            cause: String(cause),
          }).pipe(Effect.as("error" as const)),
        ),
      );

    const captureBaseline: CheckpointServiceV2Shape["captureBaseline"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          if (!(yield* checkpointStore.isGitRepository(input.scope.cwd))) {
            return;
          }

          const checkpointRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const exists = yield* checkpointStore.hasCheckpointRef({
            cwd: input.scope.cwd,
            checkpointRef,
          });
          if (exists) {
            return;
          }

          yield* checkpointStore
            .captureCheckpoint({
              cwd: input.scope.cwd,
              checkpointRef,
            })
            .pipe(
              Effect.timeout(BASELINE_CAPTURE_BUDGET),
              Effect.tap((capture) =>
                capture.skippedPaths.length > 0
                  ? Effect.logWarning("checkpoint capture skipped unreadable paths", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      skippedCount: capture.skippedPaths.length,
                      skippedPaths: capture.skippedPaths,
                    })
                  : Effect.void,
              ),
              Effect.catchTags({
                VcsUnsupportedOperationError: () => Effect.void,
              }),
            );
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointBaselineCaptureError({
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
              cause,
            }),
        ),
      );

    const materializeBaselineCheckpoint: CheckpointServiceV2Shape["materializeBaselineCheckpoint"] =
      (input) =>
        withWorkspaceLock(
          input.scope.cwd,
          Effect.gen(function* () {
            const checkpointRef = yield* checkpointRefFor({
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
            });
            const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
            });
            const repository =
              input.forceMissing === true ? "missing" : yield* probeRepository(input.scope);
            const status =
              repository === "repository"
                ? yield* checkpointStore
                    .hasCheckpointRef({
                      cwd: input.scope.cwd,
                      checkpointRef,
                    })
                    .pipe(
                      Effect.map((exists) => (exists ? ("ready" as const) : ("missing" as const))),
                      Effect.catch((cause) =>
                        Effect.logWarning("orchestration V2 baseline ref lookup failed", {
                          scopeId: input.scope.id,
                          checkpointRef,
                          cause: String(cause),
                        }).pipe(Effect.as("error" as const)),
                      ),
                    )
                : repository;
            return makeCheckpoint({
              id: checkpointId,
              scope: input.scope,
              runId: null,
              nodeId: input.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: null,
              ref: checkpointRef,
              status,
              files: [],
              capturedAt: input.capturedAt,
            });
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointCaptureError({
                scopeId: input.scope.id,
                cause,
              }),
          ),
        );

    const capture: CheckpointServiceV2Shape["capture"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const parentCheckpointId =
            input.ordinalWithinScope > 0
              ? yield* checkpointIdForScopeOrdinal(idAllocator, {
                  scopeId: input.scope.id,
                  ordinalWithinScope: input.ordinalWithinScope - 1,
                })
              : null;
          const checkpointRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const previousCheckpointRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: Math.max(0, input.ordinalWithinScope - 1),
          });

          const repository =
            input.forceMissing === true ? "missing" : yield* probeRepository(input.scope);
          if (repository !== "repository") {
            return makeCheckpoint({
              id: checkpointId,
              scope: input.scope,
              runId: input.runId,
              nodeId: input.nodeId,
              parentCheckpointId,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: input.appRunOrdinal,
              ref: checkpointRef,
              status: repository,
              files: [],
              capturedAt: input.capturedAt,
            });
          }

          const captureStatus = yield* checkpointStore
            .captureCheckpoint({
              cwd: input.scope.cwd,
              checkpointRef,
            })
            .pipe(
              Effect.tap((capture) =>
                capture.skippedPaths.length > 0
                  ? Effect.logWarning("checkpoint capture skipped unreadable paths", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      skippedCount: capture.skippedPaths.length,
                      skippedPaths: capture.skippedPaths,
                    })
                  : Effect.void,
              ),
              Effect.as("ready" as const),
              Effect.catchTags({
                VcsUnsupportedOperationError: () => Effect.succeed("missing" as const),
              }),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 checkpoint capture failed", {
                  scopeId: input.scope.id,
                  checkpointRef,
                  cause: String(cause),
                }).pipe(Effect.as("error" as const)),
              ),
            );

          if (captureStatus !== "ready") {
            return makeCheckpoint({
              id: checkpointId,
              scope: input.scope,
              runId: input.runId,
              nodeId: input.nodeId,
              parentCheckpointId,
              ordinalWithinScope: input.ordinalWithinScope,
              appRunOrdinal: input.appRunOrdinal,
              ref: checkpointRef,
              status: captureStatus,
              files: [],
              capturedAt: input.capturedAt,
            });
          }

          const previousExists = yield* checkpointStore
            .hasCheckpointRef({
              cwd: input.scope.cwd,
              checkpointRef: previousCheckpointRef,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 previous checkpoint ref lookup failed", {
                  scopeId: input.scope.id,
                  checkpointRef: previousCheckpointRef,
                  cause: String(cause),
                }).pipe(Effect.as(false)),
              ),
            );
          const refs = {
            cwd: input.scope.cwd,
            fromCheckpointRef: previousCheckpointRef,
            toCheckpointRef: checkpointRef,
          };
          // A pull or rebase can change thousands of files the turn did not write.
          const files = previousExists
            ? yield* Effect.all([
                checkpointStore.diffCheckpoints({
                  ...refs,
                  fallbackFromToHead: false,
                  ignoreWhitespace: false,
                  format: "numstat",
                }),
                checkpointStore.listAuthoredPaths(refs).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration V2 checkpoint authored paths failed", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      cause: String(cause),
                    }).pipe(Effect.as(null)),
                  ),
                ),
              ]).pipe(
                Effect.map(([diff, authoredPaths]) =>
                  parseTurnDiffFilesFromNumstat(diff)
                    .filter((file) => !isGitImport(file, authoredPaths))
                    .map((file) => ({
                      path: file.path,
                      kind: "modified",
                      additions: file.additions,
                      deletions: file.deletions,
                    })),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration V2 checkpoint diff summary failed", {
                    scopeId: input.scope.id,
                    checkpointRef,
                    cause: String(cause),
                  }).pipe(Effect.as([])),
                ),
              )
            : [];

          return makeCheckpoint({
            id: checkpointId,
            scope: input.scope,
            runId: input.runId,
            nodeId: input.nodeId,
            parentCheckpointId,
            ordinalWithinScope: input.ordinalWithinScope,
            appRunOrdinal: input.appRunOrdinal,
            ref: checkpointRef,
            status: "ready",
            files,
            capturedAt: input.capturedAt,
          });
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointCaptureError({
              scopeId: input.scope.id,
              cause,
            }),
        ),
      );

    const restore: CheckpointServiceV2Shape["restore"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          if (input.checkpoint.status !== "ready") {
            return yield* new CheckpointRestoreError({
              scopeId: input.scope.id,
              checkpointId: input.checkpoint.id,
              cause: `Checkpoint status is ${input.checkpoint.status}.`,
            });
          }

          const restored = yield* checkpointStore.restoreCheckpoint({
            cwd: input.scope.cwd,
            checkpointRef: input.checkpoint.ref,
            fallbackToHead: false,
          });
          if (!restored) {
            return yield* new CheckpointRestoreError({
              scopeId: input.scope.id,
              checkpointId: input.checkpoint.id,
              cause: "Checkpoint ref is unavailable.",
            });
          }
        }),
      ).pipe(
        Effect.mapError((cause) =>
          isCheckpointRestoreError(cause)
            ? cause
            : new CheckpointRestoreError({
                scopeId: input.scope.id,
                checkpointId: input.checkpoint.id,
                cause,
              }),
        ),
      );

    const deleteStaleRefs: CheckpointServiceV2Shape["deleteStaleRefs"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        checkpointStore.deleteCheckpointRefs({
          cwd: input.scope.cwd,
          checkpointRefs: input.checkpoints.map((checkpoint) => checkpoint.ref),
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointDeleteStaleRefsError({
              scopeId: input.scope.id,
              checkpointIds: input.checkpoints.map((checkpoint) => checkpoint.id),
              cause,
            }),
        ),
      );

    const rewindUndoError =
      (operation: CheckpointRewindUndoError["operation"], cwd: string) => (cause: unknown) =>
        new CheckpointRewindUndoError({ operation, cwd, cause });

    const captureRewindUndoSnapshot: CheckpointServiceV2Shape["captureRewindUndoSnapshot"] =
      Effect.fn("CheckpointService.captureRewindUndoSnapshot")(
        function* (input) {
          const ref = yield* rewindUndoSnapshotRef({
            scopeId: input.scope.id,
            requestId: input.requestId,
          }).pipe(Effect.provideService(Digest.Digest, crypto));
          // A retried rewind may already have changed the files; the first snapshot is the one to keep.
          if (
            yield* checkpointStore.hasCheckpointRef({ cwd: input.scope.cwd, checkpointRef: ref })
          ) {
            return ref;
          }
          const capture = yield* withWorkspaceLock(
            input.scope.cwd,
            checkpointStore.captureCheckpoint({ cwd: input.scope.cwd, checkpointRef: ref }),
          );
          if (capture.skippedPaths.length > 0) {
            yield* Effect.logWarning("rewind undo snapshot skipped unreadable paths", {
              scopeId: input.scope.id,
              skippedPaths: capture.skippedPaths,
            });
          }
          return ref;
        },
        (effect, input) =>
          effect.pipe(Effect.mapError(rewindUndoError("capture", input.scope.cwd))),
      );

    const workspaceMatches: CheckpointServiceV2Shape["workspaceMatches"] = (input) =>
      withWorkspaceLock(
        input.cwd,
        Effect.acquireUseRelease(
          Effect.map(
            sha256Key(`${input.ref}:current`).pipe(Effect.provideService(Digest.Digest, crypto)),
            (key) => CheckpointRef.make(`${REWIND_UNDO_REFS_PREFIX}/compare/${key}`),
          ),
          (current) =>
            checkpointStore.captureCheckpoint({ cwd: input.cwd, checkpointRef: current }).pipe(
              Effect.andThen(
                checkpointStore.diffCheckpoints({
                  cwd: input.cwd,
                  fromCheckpointRef: input.ref,
                  toCheckpointRef: current,
                  fallbackFromToHead: false,
                  ignoreWhitespace: false,
                  format: "numstat",
                }),
              ),
              Effect.map((diff) => diff.trim() === ""),
            ),
          (current) =>
            checkpointStore
              .deleteCheckpointRefs({ cwd: input.cwd, checkpointRefs: [current] })
              .pipe(Effect.ignore),
        ),
      ).pipe(Effect.mapError(rewindUndoError("compare", input.cwd)));

    const restoreRewindUndoSnapshot: CheckpointServiceV2Shape["restoreRewindUndoSnapshot"] = (
      input,
    ) =>
      withWorkspaceLock(
        input.cwd,
        checkpointStore
          .restoreCheckpoint({ cwd: input.cwd, checkpointRef: input.ref, fallbackToHead: false })
          .pipe(
            Effect.flatMap((restored) =>
              restored ? Effect.void : Effect.fail("The snapshot ref is unavailable."),
            ),
          ),
      ).pipe(Effect.mapError(rewindUndoError("restore", input.cwd)));

    const deleteRewindUndoSnapshot: CheckpointServiceV2Shape["deleteRewindUndoSnapshot"] = (
      input,
    ) =>
      rewindUndoSnapshotRef({ scopeId: input.scope.id, requestId: input.requestId }).pipe(
        Effect.provideService(Digest.Digest, crypto),
        Effect.flatMap((ref) =>
          withWorkspaceLock(
            input.scope.cwd,
            checkpointStore.deleteCheckpointRefs({ cwd: input.scope.cwd, checkpointRefs: [ref] }),
          ),
        ),
        Effect.mapError(rewindUndoError("delete", input.scope.cwd)),
      );

    const deleteRewindUndoRefs: CheckpointServiceV2Shape["deleteRewindUndoRefs"] = (input) =>
      input.refs.length === 0
        ? Effect.void
        : withWorkspaceLock(
            input.cwd,
            checkpointStore.deleteCheckpointRefs({ cwd: input.cwd, checkpointRefs: input.refs }),
          ).pipe(Effect.mapError(rewindUndoError("delete", input.cwd)));

    const deleteScopeRefs: CheckpointServiceV2Shape["deleteScopeRefs"] = (input) =>
      input.scopeIds.length === 0
        ? Effect.succeed(0)
        : Effect.forEach(input.scopeIds, (scopeId) => scopeRefPrefixes(scopeId)).pipe(
            Effect.provideService(Digest.Digest, crypto),
            Effect.flatMap((prefixes) =>
              withWorkspaceLock(
                input.cwd,
                checkpointStore.deleteCheckpointRefPrefixes({
                  cwd: input.cwd,
                  prefixes: prefixes.flat(),
                }),
              ),
            ),
            Effect.mapError(
              (cause) =>
                new CheckpointScopeRefsDeleteError({
                  scopeIds: input.scopeIds,
                  cwd: input.cwd,
                  cause,
                }),
            ),
          );

    return CheckpointServiceV2.of({
      prepareRootRunScope: (input) =>
        makeRootRunScope({ ...input, idAllocator }).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointRootScopePrepareError({
                threadId: input.threadId,
                runId: input.runId,
                cause,
              }),
          ),
        ),
      captureBaseline,
      materializeBaselineCheckpoint,
      capture,
      restore,
      deleteStaleRefs,
      captureRewindUndoSnapshot,
      workspaceMatches,
      restoreRewindUndoSnapshot,
      deleteRewindUndoSnapshot,
      deleteRewindUndoRefs,
      deleteScopeRefs,
    } satisfies CheckpointServiceV2Shape);
  }),
);
