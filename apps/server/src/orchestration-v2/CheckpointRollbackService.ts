import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  latestProviderTurnForAttempt,
  type OrchestrationV2CheckCheckpointRestoreInput,
  type OrchestrationV2CheckCheckpointRestoreResult,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RewindUndo,
  OrchestrationV2RewindUndoFailureCode,
  type OrchestrationV2RollbackFailureCode,
  ProviderThreadId,
  ThreadId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  checkpointPredatesWorkspaceMove,
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
  WORKSPACE_MOVED_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import {
  CheckpointRestoreError,
  CheckpointServiceV2,
  type CheckpointServiceV2Error,
} from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { isActiveRun } from "./CommandPolicy.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "workspace-moved",
      "provider-turn-active",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "workspace-moved":
        return WORKSPACE_MOVED_RESTORE_MESSAGE;
      case "provider-turn-active":
        return "The turn is still winding down. Try the rewind again.";
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

/** How long a finished rewind can be undone. Clients offer it for less. */
const REWIND_UNDO_WINDOW_MS = 60_000;

const REWIND_UNDO_FAILED_MESSAGE =
  "The rewind could not be undone. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackUndoError extends Schema.TaggedError<CheckpointRollbackUndoError>()(
  "CheckpointRollbackUndoError",
  {
    code: OrchestrationV2RewindUndoFailureCode,
    threadId: ThreadId,
    requestId: CommandId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  /** Refusals that a retry cannot change. */
  get isRefusal(): boolean {
    return this.code !== "rewind-undo-failed";
  }

  override get message(): string {
    switch (this.code) {
      case "files-changed-since-rewind":
        return "Files changed after the rewind, so it was not undone. Nothing was changed.";
      case "rewind-undo-unavailable":
        return "This rewind can no longer be undone.";
      case "rewind-undo-expired":
        return "The time to undo this rewind has passed.";
      case "thread-busy":
        return "The thread is working; undo the rewind once it stops.";
      case "provider-unsupported":
        return "This provider cannot put a rewound conversation back.";
      case "rewind-undo-failed":
        return REWIND_UNDO_FAILED_MESSAGE;
    }
  }
}

class CheckpointRestoreCheckError extends Schema.TaggedError<CheckpointRestoreCheckError>()(
  "CheckpointRestoreCheckError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to check checkpoint restore safety.";
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isCheckpointRollbackUndoError = Schema.is(CheckpointRollbackUndoError);
const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

/** Claude and ACP refuse rollback while their in-memory turn is still set. */
function providerTurnStillActive(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const record = cause as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly cause?: unknown;
  };
  if (record._tag === "ProviderAdapterProtocolError" && record.reason === "previous_turn_active") {
    return true;
  }
  if (
    record._tag === "ProviderAdapterRollbackThreadError" ||
    record._tag === "CheckpointRollbackExecutionError"
  ) {
    return providerTurnStillActive(record.cause);
  }
  return isProviderAdapterProtocolError(cause)
    ? cause.reason === "previous_turn_active"
    : isProviderAdapterRollbackThreadError(cause)
      ? providerTurnStillActive(cause.cause)
      : false;
}
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);

/**
 * The message clients see when a rollback fails. Only a held Git index lock
 * gets its own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "shared-workspace") return SHARED_WORKSPACE_RESTORE_MESSAGE;
  if (error.reason === "workspace-moved") return WORKSPACE_MOVED_RESTORE_MESSAGE;
  if (error.reason === "provider-turn-active") return error.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export function rollbackFailureCode(
  error: CheckpointRollbackExecutionError,
): OrchestrationV2RollbackFailureCode | undefined {
  switch (error.reason) {
    case "shared-workspace":
      return "shared-workspace";
    case "workspace-moved":
      return "workspace-moved";
    case "provider-turn-active":
      return "provider-turn-active";
    case "rollback-target-invalid":
      return "checkpoint-unavailable";
    case "active-provider-changed":
    case "provider-turn-unavailable":
      return "rollback-failed";
    case "unexpected-failure": {
      const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
      return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
        ? "git-index-locked"
        : undefined;
    }
  }
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** When set, the rollback transaction records this as `rollbackCompletedRequestId`. */
    readonly commandId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
  readonly checkRestoreSafety: (
    input: OrchestrationV2CheckCheckpointRestoreInput,
  ) => Effect.Effect<OrchestrationV2CheckCheckpointRestoreResult, CheckpointRestoreCheckError>;
  /**
   * Puts back the rewind `requestId` from the thread's `rewindUndo`: files (when the rewind
   * restored them and they still match), the provider conversation, and turn and checkpoint
   * state, in one commit. Safe to repeat after a crash; a rewind already undone succeeds.
   */
  readonly undo: (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackUndoError>;
  /** Deletes what a rewind kept for its undo. Never fails: a failure leaves only unused refs. */
  readonly discardUndo: (input: {
    readonly threadId: ThreadId;
    readonly undo: OrchestrationV2RewindUndo;
  }) => Effect.Effect<void>;
  /**
   * Deletes the checkpoint refs and undo snapshots a purged thread's scopes kept. A workspace that
   * no longer exists has nothing to delete; any other failure surfaces so the effect retries.
   */
  readonly purgeScopeRefs: (input: {
    readonly scopes: ReadonlyArray<{
      readonly scopeId: CheckpointScopeId;
      readonly cwd: string;
    }>;
  }) => Effect.Effect<void, CheckpointServiceV2Error | PlatformError.PlatformError>;
  /** Deletes the undo snapshot of a rewind that finally failed. Never fails. */
  readonly discardFailedRollback: (input: {
    readonly threadId: ThreadId;
    readonly scopeId: CheckpointScopeId;
    readonly requestId: CommandId;
  }) => Effect.Effect<void>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly commandId?: CommandId;
    }) {
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback, staleCheckpoints } =
        context;
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        checkpoint.scopeId !== scope.id ||
        // Missing snapshots support conversation rewind only.
        (checkpoint.status !== "ready" &&
          !(input.restoreFiles === false && checkpoint.status === "missing"))
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
      const rollbackTarget: ProviderAdapter.ProviderAdapterV2RollbackTarget =
        targetOrdinal === 0
          ? {
              type: "thread_start",
              checkpointId: checkpoint.id,
              appRunOrdinal: 0,
            }
          : yield* Effect.gen(function* () {
              const targetTurn =
                latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
                context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
              if (
                targetAttempt === undefined ||
                targetTurn === undefined ||
                targetTurn.providerThreadId !== providerThread.id
              ) {
                return yield* new CheckpointRollbackExecutionError({
                  reason: "provider-turn-unavailable",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                });
              }
              const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
                providerThreadId: providerThread.id,
                providerTurnId: targetTurn.id,
                attemptId: targetAttempt.id,
              });
              const message =
                attempt === undefined
                  ? undefined
                  : yield* projections.getRunMessage(input.threadId, attempt.runId);
              return {
                type: "provider_turn" as const,
                checkpointId: checkpoint.id,
                appRunOrdinal: targetOrdinal,
                providerTurn: targetTurn,
                ...(message === undefined ? {} : { message }),
              };
            });

      const restoreFiles = input.restoreFiles !== false;
      if (
        restoreFiles &&
        checkpointPredatesWorkspaceMove(context.thread, checkpoint.appRunOrdinal)
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "workspace-moved",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const isolated = isCheckpointRestoreIsolated(context.thread, scope, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      const { worktreePath, branch } = context.thread;
      // Recreated only where the server would have made it, as turn start does.
      if (worktreePath != null && branch != null) {
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow.pruneWorktrees({ cwd: project.value.workspaceRoot }).pipe(
              Effect.andThen(
                gitWorkflow.createWorktree({
                  cwd: project.value.workspaceRoot,
                  refName: branch,
                  path: worktreePath,
                }),
              ),
            );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              // Set aside, not removed: a checkout that fails puts the folder and its files back.
              yield* Effect.acquireUseRelease(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  return aside;
                }),
                () => recreate,
                (aside, exit) =>
                  (Exit.isSuccess(exit)
                    ? Effect.void
                    : fileSystem
                        .remove(worktreePath, { recursive: true, force: true })
                        .pipe(
                          Effect.andThen(
                            fileSystem.rename(path.join(aside, "folder"), worktreePath),
                          ),
                        )
                  ).pipe(
                    Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Edit from here left a worktree folder set aside", {
                        worktreePath,
                        setAside: path.join(aside, "folder"),
                        cause,
                      }),
                    ),
                  ),
              );
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A rewind its requester can undo keeps what the undo needs. The snapshot comes first: if it
      // fails, the rewind fails before it changed anything.
      const retainUndo = input.commandId !== undefined && session.undoRollback !== undefined;
      const undoFiles: OrchestrationV2RewindUndo["files"] =
        input.commandId === undefined || !retainUndo
          ? { type: "untouched", reason: "not-kept" }
          : restoreFiles
            ? {
                type: "snapshot",
                ref: yield* checkpoints.captureRewindUndoSnapshot({
                  scope,
                  requestId: input.commandId,
                }),
                restoredFrom: checkpoint.ref,
              }
            : {
                type: "untouched",
                reason:
                  context.thread.worktreePath === null ? "project-directory" : "conversation-only",
              };

      const snapshot: Pick<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        "providerThread" | "rollbackUndo"
      > =
        runsToRollback.length === 0
          ? { providerThread }
          : yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
              ...(retainUndo ? { retainUndo: true } : {}),
            });
      if (input.restoreFiles !== false) yield* checkpoints.restore({ scope, checkpoint });
      // Kept refs are deleted when the undo is no longer possible.
      if (staleCheckpoints.length > 0 && !retainUndo) {
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleCheckpoints });
      }

      // Lock against full-row thread writes that could restore the old native session after rollback.
      yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          if (input.commandId !== undefined) {
            // Read under the lock: the provider rollback above is slow, and `context.thread`
            // would write back an edit made while it ran.
            const current = yield* projections.getThread(input.threadId);
            const rewoundRootNodeIds = new Set(runsToRollback.map((run) => run.rootNodeId));
            const rewindUndo: OrchestrationV2RewindUndo = {
              requestId: input.commandId,
              expiresAt: DateTime.add(now, { milliseconds: REWIND_UNDO_WINDOW_MS }),
              targetOrdinal,
              scope: { id: scope.id, cwd: scope.cwd },
              files: undoFiles,
              provider: retainUndo
                ? {
                    type: "restorable",
                    ...(snapshot.rollbackUndo?.retainedNativeThreadId === undefined
                      ? {}
                      : { retainedNativeThreadId: snapshot.rollbackUndo.retainedNativeThreadId }),
                  }
                : { type: "unsupported" },
              runs: runsToRollback.map((run) => ({
                runId: run.id,
                status: run.status,
                completedAt: run.completedAt,
              })),
              nodes: context.rootNodes
                .filter((node) => rewoundRootNodeIds.has(node.id))
                .map((node) => ({
                  nodeId: node.id,
                  status: node.status,
                  completedAt: node.completedAt,
                })),
              staleCheckpoints: retainUndo
                ? staleCheckpoints.map((stale) => ({ id: stale.id, ref: stale.ref }))
                : [],
              providerThreadBefore: providerThread,
            };
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...current,
                  pendingRollback: null,
                  rollbackFailure: null,
                  rewindUndo,
                  rollbackUndoFailure: null,
                  rollbackCompletedRequestId: input.commandId,
                  ...(current.rollbackInProgressRequestId === input.commandId
                    ? { rollbackInProgressRequestId: null }
                    : {}),
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          for (const staleCheckpoint of staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          for (const run of runsToRollback) {
            const rootNode = context.rootNodes.find((candidate) => candidate.id === run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          yield* eventSink.write({ events });
        }),
      );
    });

    const checkRestoreSafety = Effect.fn("orchestrationV2.checkpointRollback.checkRestoreSafety")(
      function* (input: OrchestrationV2CheckCheckpointRestoreInput) {
        const [thread, checkpointContext] = yield* Effect.all([
          projections.getThread(input.threadId),
          projections.getCheckpointContext(input.threadId),
        ]);
        const checkpoint = checkpointContext.checkpoints.findLast(
          (candidate) =>
            (candidate.status === "ready" || candidate.status === "missing") &&
            (input.turnCount === 0
              ? candidate.ordinalWithinScope === 0 && candidate.appRunOrdinal === null
              : candidate.appRunOrdinal === input.turnCount),
        );
        const removedTurnCount = checkpointContext.runs.filter(
          (run) =>
            run.ordinal > input.turnCount &&
            (run.status === "completed" ||
              run.status === "interrupted" ||
              run.status === "failed" ||
              run.status === "cancelled"),
        ).length;
        const scope =
          checkpoint === undefined
            ? undefined
            : checkpointContext.checkpointScopes.find(
                (candidate) => candidate.id === checkpoint.scopeId,
              );
        if (checkpoint === undefined || checkpoint.status !== "ready" || scope === undefined) {
          return {
            canRestoreFiles: false as const,
            reason: "checkpoint-missing" as const,
            removedTurnCount,
          };
        }
        if (checkpointPredatesWorkspaceMove(thread, checkpoint.appRunOrdinal)) {
          return {
            canRestoreFiles: false as const,
            reason: "workspace-moved" as const,
            removedTurnCount,
          };
        }
        const isolated = yield* isCheckpointRestoreIsolated(thread, scope, {
          fileSystem,
          projections,
          projects,
          path,
        });
        if (!isolated) {
          return {
            canRestoreFiles: false as const,
            reason: "shared-workspace" as const,
            inProjectDirectory: thread.worktreePath === null,
            removedTurnCount,
          };
        }
        return {
          canRestoreFiles: true as const,
          removedTurnCount,
        };
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointRestoreCheckError({
                threadId: input.threadId,
                cause,
              }),
          ),
        ),
    );

    const undoRewind = Effect.fn("orchestrationV2.checkpointRollback.undo")(function* (input: {
      readonly threadId: ThreadId;
      readonly requestId: CommandId;
    }) {
      const refuse = (code: OrchestrationV2RewindUndoFailureCode) =>
        new CheckpointRollbackUndoError({
          code,
          threadId: input.threadId,
          requestId: input.requestId,
        });
      const records = yield* projections.getThreadRecords(input.threadId, [
        "runs",
        "providerThreads",
        "providerSessions",
      ]);
      const thread = records.thread;
      if (thread.rollbackUndoneRequestId === input.requestId) return;
      const undo = thread.rewindUndo;
      if (undo == null || undo.requestId !== input.requestId) {
        return yield* refuse("rewind-undo-unavailable");
      }
      if (undo.provider.type === "unsupported") return yield* refuse("provider-unsupported");
      if (records.runs.some(isActiveRun)) return yield* refuse("thread-busy");
      const providerThread = records.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      const undoRollback = Effect.fnUntraced(function* () {
        if (providerThread === undefined || providerThread.providerSessionId === null) {
          return yield* refuse("rewind-undo-unavailable");
        }
        // Repeating after a crash finds the files already put back.
        if (undo.files.type === "snapshot") {
          const atRewind = yield* checkpoints.workspaceMatches({
            cwd: undo.scope.cwd,
            ref: undo.files.restoredFrom,
          });
          if (
            !atRewind &&
            !(yield* checkpoints.workspaceMatches({ cwd: undo.scope.cwd, ref: undo.files.ref }))
          ) {
            return yield* refuse("files-changed-since-rewind");
          }
        }
        const existingSession = records.providerSessions.find(
          (candidate) => candidate.id === providerThread.providerSessionId,
        );
        const session = yield* sessions.open({
          threadId: input.threadId,
          providerSessionId: providerThread.providerSessionId,
          modelSelection: thread.modelSelection,
          runtimePolicy: yield* runtimePolicy.resolve({
            thread,
            modelSelection: thread.modelSelection,
          }),
          ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
          ...(providerThread.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        });
        if (session.undoRollback === undefined) return yield* refuse("provider-unsupported");
        const restoredProviderThread = yield* session.undoRollback({
          providerThread,
          providerThreadBefore: undo.providerThreadBefore,
          undo:
            undo.provider.type !== "restorable" ||
            undo.provider.retainedNativeThreadId === undefined
              ? {}
              : { retainedNativeThreadId: undo.provider.retainedNativeThreadId },
        });
        if (undo.files.type === "snapshot") {
          yield* checkpoints.restoreRewindUndoSnapshot({
            cwd: undo.scope.cwd,
            ref: undo.files.ref,
          });
        }

        yield* threadCommands.withLock(
          input.threadId,
          Effect.gen(function* () {
            const current = yield* projections.getThreadRecords(input.threadId, [
              "runs",
              "nodes",
              "checkpoints",
            ]);
            if (current.thread.rewindUndo?.requestId !== input.requestId) {
              // Something ended the undo while the files went back: the records stay rewound, so
              // the files return to the rewind too.
              if (undo.files.type === "snapshot") {
                yield* checkpoints.restoreRewindUndoSnapshot({
                  cwd: undo.scope.cwd,
                  ref: undo.files.restoredFrom,
                });
              }
              return yield* refuse("rewind-undo-unavailable");
            }
            const now = yield* DateTime.now;
            const makeEvent = <Event extends OrchestrationV2DomainEvent>(
              event: Omit<Event, "id">,
            ) =>
              Effect.map(
                ids.allocate.event({ threadId: event.threadId }),
                (id) => ({ ...event, id }) as Event,
              );
            const events: Array<OrchestrationV2DomainEvent> = [];
            // Before the provider thread: putting it back also points the thread at it again.
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...current.thread,
                  rewindUndo: null,
                  rollbackUndoneRequestId: input.requestId,
                  rollbackUndoInProgressRequestId: null,
                  rollbackUndoFailure: null,
                  updatedAt: now,
                },
              }),
            );
            events.push(
              yield* makeEvent({
                type: "provider-thread.updated",
                threadId: input.threadId,
                driver: restoredProviderThread.driver,
                providerInstanceId: restoredProviderThread.providerInstanceId,
                occurredAt: now,
                payload: { ...restoredProviderThread, updatedAt: now },
              }),
            );
            const staleIds = new Set(undo.staleCheckpoints.map((stale) => stale.id));
            for (const checkpoint of current.checkpoints) {
              if (!staleIds.has(checkpoint.id) || checkpoint.status !== "stale") continue;
              events.push(
                yield* makeEvent({
                  type: "checkpoint.captured",
                  threadId: input.threadId,
                  ...(checkpoint.runId === null ? {} : { runId: checkpoint.runId }),
                  nodeId: checkpoint.nodeId,
                  providerInstanceId: restoredProviderThread.providerInstanceId,
                  occurredAt: now,
                  payload: { ...checkpoint, status: "ready" },
                }),
              );
            }
            for (const saved of undo.runs) {
              const run = current.runs.find((candidate) => candidate.id === saved.runId);
              if (run === undefined || run.status !== "rolled_back") continue;
              events.push(
                yield* makeEvent({
                  type: "run.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...run, status: saved.status, completedAt: saved.completedAt },
                }),
              );
            }
            for (const saved of undo.nodes) {
              const node = current.nodes.find((candidate) => candidate.id === saved.nodeId);
              if (node === undefined || node.status !== "rolled_back") continue;
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  ...(node.runId === null ? {} : { runId: node.runId }),
                  nodeId: node.id,
                  providerInstanceId:
                    current.runs.find((run) => run.rootNodeId === node.id)?.providerInstanceId ??
                    restoredProviderThread.providerInstanceId,
                  occurredAt: now,
                  payload: { ...node, status: saved.status, completedAt: saved.completedAt },
                }),
              );
            }
            yield* eventSink.write({ events });
          }),
        );
        if (undo.files.type === "snapshot") {
          yield* checkpoints
            .deleteRewindUndoRefs({ cwd: undo.scope.cwd, refs: [undo.files.ref] })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Failed to delete an undone rewind's snapshot", { cause }),
              ),
            );
        }
      });
      // Storage cleanup removes worktrees under the same lease; only a file restore reserves it.
      if (thread.worktreePath === null) return yield* undoRollback();
      const worktreePath = path.resolve(thread.worktreePath);
      const leased = withWorkspaceLease(worktreePath, undoRollback());
      yield* undo.files.type === "snapshot"
        ? withCheckpointRestoreReservation(fileSystem, path, worktreePath, leased)
        : leased;
    });

    const discardUndo = Effect.fn("orchestrationV2.checkpointRollback.discardUndo")(
      function* (input: { readonly threadId: ThreadId; readonly undo: OrchestrationV2RewindUndo }) {
        const refs = [
          ...(input.undo.files.type === "snapshot" ? [input.undo.files.ref] : []),
          ...input.undo.staleCheckpoints.map((stale) => stale.ref),
        ];
        if (refs.length === 0 || !(yield* fileSystem.exists(input.undo.scope.cwd))) return;
        yield* checkpoints.deleteRewindUndoRefs({ cwd: input.undo.scope.cwd, refs });
      },
      (effect, input) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to delete what a rewind kept for its undo", {
              threadId: input.threadId,
              requestId: input.undo.requestId,
              cause,
            }),
          ),
        ),
    );

    const purgeScopeRefs: CheckpointRollbackServiceV2Shape["purgeScopeRefs"] = Effect.fn(
      "orchestrationV2.checkpointRollback.purgeScopeRefs",
    )(function* (input) {
      const scopeIdsByCwd = new Map<string, Array<CheckpointScopeId>>();
      for (const scope of input.scopes) {
        scopeIdsByCwd.set(scope.cwd, [...(scopeIdsByCwd.get(scope.cwd) ?? []), scope.scopeId]);
      }
      for (const [cwd, scopeIds] of scopeIdsByCwd) {
        // A workspace that is gone holds no refs this server can reach.
        if (!(yield* fileSystem.exists(cwd))) continue;
        yield* checkpoints.deleteScopeRefs({ cwd, scopeIds });
      }
    });

    const discardFailedRollback = Effect.fn("orchestrationV2.checkpointRollback.discardFailed")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly scopeId: CheckpointScopeId;
        readonly requestId: CommandId;
      }) {
        const [thread, context] = yield* Effect.all([
          projections.getThread(input.threadId),
          projections.getCheckpointContext(input.threadId),
        ]);
        // A rewind that committed keeps its snapshot for the undo.
        if (thread.rewindUndo?.requestId === input.requestId) return;
        const scope = context.checkpointScopes.find((candidate) => candidate.id === input.scopeId);
        if (scope === undefined || !(yield* fileSystem.exists(scope.cwd))) return;
        yield* checkpoints.deleteRewindUndoSnapshot({ scope, requestId: input.requestId });
      },
      (effect, input) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to delete a failed rewind's undo snapshot", {
              threadId: input.threadId,
              requestId: input.requestId,
              cause,
            }),
          ),
        ),
    );

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: providerTurnStillActive(cause)
                      ? "provider-turn-active"
                      : "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
      checkRestoreSafety,
      undo: Effect.fnUntraced(
        function* (input) {
          return yield* undoRewind(input);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackUndoError(cause)
                ? cause
                : new CheckpointRollbackUndoError({
                    code: providerTurnStillActive(cause) ? "thread-busy" : "rewind-undo-failed",
                    threadId: input.threadId,
                    requestId: input.requestId,
                    cause,
                  }),
            ),
          ),
      ),
      discardUndo,
      purgeScopeRefs,
      discardFailedRollback,
    });
  }),
);
