// @effect-diagnostics nodeBuiltinImport:off - command ids need a random suffix, as attachmentStore does.
import {
  CommandId,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  FLEET_SUMMARY_PROGRESS_LIMIT,
  FleetCoordinatorSessionDigest,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as LedgerDb from "./LedgerDb.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as NodeReads from "./nodeReads.ts";

/**
 * One coordinator session per term: the machine holding the term creates one, a machine that
 * loses the term seals its own read-only, and the previous term's machine answers a digest for
 * the opening message. The term itself stays server-side. The session uses the scratch project,
 * or a standalone repository when scratch is off because the T3 home sits inside a checkout.
 */

const RECONCILE_INTERVAL = Duration.seconds(30);

export class FleetCoordinatorSessionError extends Schema.TaggedError<FleetCoordinatorSessionError>()(
  "FleetCoordinatorSessionError",
  {
    reason: Schema.Literals(["storage", "launch", "seal"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Coordinator session ${this.reason} failed.`;
  }
}

class CoordinatorSessionUnconfiguredError extends Schema.TaggedError<CoordinatorSessionUnconfiguredError>()(
  "CoordinatorSessionUnconfiguredError",
  {},
) {
  override get message(): string {
    return "No model is configured for new threads.";
  }
}

const causeTag = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) return undefined;
  const tag = cause._tag;
  return typeof tag === "string" ? tag : undefined;
};

const causeText = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null || !("message" in cause)) return undefined;
  const message = cause.message;
  return typeof message === "string" && message.length > 0 ? message : undefined;
};

// Operator-facing text only. Other causes contribute a tag, not defect text.
const sessionFailureReason = (error: FleetCoordinatorSessionError): string => {
  const tag = causeTag(error.cause);
  if (
    tag === "ScratchUnavailableError" ||
    tag === "CoordinatorSessionUnconfiguredError" ||
    tag === "ScratchProjectError" ||
    tag === "ScratchFolderError"
  ) {
    const text = causeText(error.cause);
    if (text !== undefined) return text;
  }
  return tag === undefined ? error.reason : `${error.reason}:${tag}`;
};

interface SessionRow {
  readonly thread_id: string;
  readonly created_at: string;
  readonly sealed: number;
}

const sessionRow = (row: SessionRow) => ({
  threadId: ThreadId.make(row.thread_id),
  createdAt: row.created_at,
  sealed: row.sealed === 1,
});

export class FleetCoordinatorSessions extends Context.Service<
  FleetCoordinatorSessions,
  {
    /** The session of the term this machine currently holds, when it holds one. */
    readonly currentSession: Effect.Effect<
      { readonly threadId: ThreadId } | null,
      FleetCoordinatorSessionError
    >;
    /** What a linked machine asks for: this machine's newest sealed session. */
    readonly predecessorDigest: Effect.Effect<
      FleetCoordinatorSessionDigest,
      FleetCoordinatorSessionError
    >;
    /** Create or seal so the stored sessions match the committed term. Idempotent. */
    readonly reconcile: (
      hint?: CoordinatorTerm.CoordinatorTermTransition,
    ) => Effect.Effect<void, FleetCoordinatorSessionError>;
    /** Wakes when this machine's current session changes, so subscribers resync. */
    readonly changes: Stream.Stream<void>;
    /** The board's stream: coordinator and this machine's session entry, deduplicated. */
    readonly subscribe: Effect.Effect<
      Stream.Stream<
        {
          readonly coordinatorId: EnvironmentId | null;
          readonly sessionThreadId: string | null;
        },
        never
      >,
      never
    >;
  }
>()("t3/ledger/FleetCoordinatorSessions") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* NodeReads.migrate;
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environmentId = yield* identity.getEnvironmentId;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const wakes = yield* PubSub.unbounded<void>();
  const wake = PubSub.publish(wakes, undefined).pipe(Effect.asVoid);

  const loadRows = sql<SessionRow>`
    SELECT thread_id, created_at, sealed
    FROM fleet_coordinator_sessions
    ORDER BY created_at
  `.pipe(
    Effect.map((rows) => rows.map(sessionRow)),
    Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "storage", cause })),
  );

  const currentSession = terms.read(CoordinatorTerm.FLEET_TERM_KEY).pipe(
    Effect.orElseSucceed(() => ({ term: 0, coordinatorId: null })),
    Effect.flatMap((snapshot) =>
      snapshot.term > 0 && snapshot.coordinatorId === environmentId
        ? loadRows.pipe(
            Effect.map((rows) => {
              const open = rows.filter((row) => !row.sealed);
              const latest = open[open.length - 1];
              return latest === undefined ? null : { threadId: latest.threadId };
            }),
          )
        : Effect.succeed(null),
    ),
  );

  const sealThread = Effect.fn("FleetCoordinatorSessions.sealThread")(function* (
    threadId: ThreadId,
  ) {
    // A thread deleted out from under the registry counts as terminal; nothing can send to it.
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) {
      yield* orchestrator
        .dispatch({
          type: "thread.seal",
          commandId: CommandId.make(`coordinator-session-seal:${threadId}`),
          threadId,
        })
        .pipe(
          Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "seal", cause })),
        );
    }
    yield* sql`
      UPDATE fleet_coordinator_sessions SET sealed = 1 WHERE thread_id = ${threadId}
    `.pipe(
      Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "storage", cause })),
    );
    yield* wake;
  });

  const digestOf = Effect.fn("FleetCoordinatorSessions.digestOf")(function* (threadId: ThreadId) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const descriptor = yield* environment.getDescriptor.pipe(Effect.orElseSucceed(() => null));
    const progress = shell?.latestMessagePreview?.text ?? shell?.latestVisibleMessage?.text ?? "";
    return {
      threadId,
      label: descriptor?.label ?? null,
      title: shell?.title ?? null,
      sessionRun: shell?.status ?? null,
      lastProgress: progress.slice(0, FLEET_SUMMARY_PROGRESS_LIMIT) || null,
      branch: shell?.branch ?? null,
    } satisfies FleetCoordinatorSessionDigest;
  });

  const predecessorDigest = loadRows.pipe(
    Effect.flatMap((rows) => {
      const sealed = rows.filter((row) => row.sealed);
      const latest = sealed[sealed.length - 1];
      return latest === undefined
        ? Effect.succeed({
            threadId: null,
            label: null,
            title: null,
            sessionRun: null,
            lastProgress: null,
            branch: null,
          } satisfies FleetCoordinatorSessionDigest)
        : digestOf(latest.threadId).pipe(
            Effect.orElseSucceed(
              () =>
                ({
                  threadId: null,
                  label: null,
                  title: null,
                  sessionRun: null,
                  lastProgress: null,
                  branch: null,
                }) satisfies FleetCoordinatorSessionDigest,
            ),
          );
    }),
  );

  const resolveLaunch = Effect.fn("FleetCoordinatorSessions.resolveLaunch")(function* () {
    const scratch = yield* folders.ensureScratchProject.pipe(
      Effect.catchTags({
        ScratchUnavailableError: (error) =>
          error.repositoryRoot === undefined ? Effect.fail(error) : folders.ensureStandaloneProject,
      }),
      Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "launch", cause })),
    );
    const projectSettings = yield* settings.getSettings.pipe(
      Effect.map((stored) => resolveProjectSettings(stored, scratch.projectId).settings),
      Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "launch", cause })),
    );
    const available = yield* providers.getProviders;
    const resolved = resolveNewThreadModelSelection({
      defaultSelection: projectSettings.defaultModelSelection,
      fallbackSelection: projectSettings.fallbackModelSelection,
      providers: available,
      settings: projectSettings,
      projectId: scratch.projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
    return resolved.selection === null
      ? null
      : {
          projectId: scratch.projectId,
          modelSelection: resolved.selection,
          runtimeMode: projectSettings.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
        };
  });

  const openingText = (
    predecessorId: EnvironmentId | null,
    digest: FleetCoordinatorSessionDigest | null,
  ) => {
    if (predecessorId === null) return "你现在是机群协调者。";
    if (predecessorId === environmentId) {
      return "你现在是机群协调者。上一任协调者就是这台电脑，没有可交接的会话。";
    }
    if (digest === null || digest.threadId === null) {
      return "你现在是机群协调者，接任自另一台电脑。上一任的会话摘要取不到，从这里重新开始。";
    }
    const link = formatThreadLink(
      { environmentId: predecessorId, threadId: ThreadId.make(digest.threadId) },
      digest.title ?? "上一任协调者会话",
    );
    const lines = [
      `你现在是机群协调者，接任自${digest.label ?? "另一台电脑"}。`,
      `上一任会话：${link}`,
      digest.sessionRun === null ? null : `状态：${digest.sessionRun}`,
      digest.branch === null ? null : `分支：${digest.branch}`,
      digest.lastProgress === null ? null : `最近进展：${digest.lastProgress}`,
    ];
    return lines.filter((line) => line !== null).join("\n");
  };

  const createSession = Effect.fn("FleetCoordinatorSessions.createSession")(function* (
    predecessorId: EnvironmentId | null,
    digest: FleetCoordinatorSessionDigest | null,
  ) {
    const launch = yield* resolveLaunch();
    if (launch === null) {
      return yield* new FleetCoordinatorSessionError({
        reason: "launch",
        cause: new CoordinatorSessionUnconfiguredError(),
      });
    }
    const text = openingText(predecessorId, digest);
    const commandId = CommandId.make(`coordinator-session:${NodeCrypto.randomUUID()}`);
    yield* launches
      .launch({
        commandId,
        projectId: launch.projectId,
        title: "协调者会话",
        modelSelection: launch.modelSelection,
        runtimeMode: launch.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { text, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "launch", cause })),
        Effect.flatMap((result) =>
          DateTime.now.pipe(
            Effect.flatMap(
              (now) =>
                sql`
                INSERT INTO fleet_coordinator_sessions (thread_id, created_at, sealed)
                VALUES (${result.threadId}, ${DateTime.formatIso(now)}, 0)
              `,
            ),
            Effect.mapError(
              (cause) => new FleetCoordinatorSessionError({ reason: "storage", cause }),
            ),
          ),
        ),
      );
    yield* wake;
  });

  const fetchDigest = Effect.fn("FleetCoordinatorSessions.fetchDigest")(function* (
    predecessorId: EnvironmentId,
  ) {
    return yield* peers
      .call({
        environmentId: predecessorId,
        tool: "fleet_coordinator_session",
        arguments: {},
        limits: { runtimeMode: "auto", interactionMode: "default" },
        success: FleetCoordinatorSessionDigest,
      })
      .pipe(Effect.orElseSucceed(() => null));
  });

  // Resolves true only when this pass created a session; passes that had nothing to create
  // (term moved away, a session already open) say nothing about whether creating works.
  const reconcileStep = Effect.fn("FleetCoordinatorSessions.reconcile")(function* (
    hint?: CoordinatorTerm.CoordinatorTermTransition,
  ) {
    const snapshot = yield* terms
      .read(CoordinatorTerm.FLEET_TERM_KEY)
      .pipe(
        Effect.mapError((cause) => new FleetCoordinatorSessionError({ reason: "storage", cause })),
      );
    const rows = yield* loadRows;
    const open = rows.filter((row) => !row.sealed);
    const holding = snapshot.term > 0 && snapshot.coordinatorId === environmentId;
    if (!holding) {
      yield* Effect.forEach(open, (row) => sealThread(row.threadId), { discard: true });
      return false;
    }
    if (open.length > 0) return false;
    const predecessorId =
      hint !== undefined && hint.after.term === snapshot.term ? hint.before.coordinatorId : null;
    const digest =
      predecessorId === null ? null : yield* fetchDigest(EnvironmentId.make(predecessorId));
    yield* createSession(predecessorId === null ? null : EnvironmentId.make(predecessorId), digest);
    return true;
  });
  const reconcile = (hint?: CoordinatorTerm.CoordinatorTermTransition) =>
    reconcileStep(hint).pipe(Effect.asVoid);

  const reportedFailure = yield* Ref.make<string | null>(null);
  const noteFailure = Effect.fn("FleetCoordinatorSessions.noteFailure")(function* (
    error: FleetCoordinatorSessionError,
  ) {
    const reason = sessionFailureReason(error);
    const previous = yield* Ref.getAndSet(reportedFailure, reason);
    if (previous === reason) return;
    yield* Effect.logError(`Coordinator session reconcile failed: ${reason}`);
  });
  const noteSuccess = Ref.getAndSet(reportedFailure, null).pipe(
    Effect.flatMap((previous) =>
      previous === null ? Effect.void : Effect.logInfo("Coordinator session reconcile recovered."),
    ),
  );
  const runReconcile = (hint?: CoordinatorTerm.CoordinatorTermTransition) =>
    reconcileStep(hint).pipe(
      Effect.tap((created) => (created ? noteSuccess : Effect.void)),
      Effect.catch((error) => noteFailure(error)),
    );

  yield* forkParked(
    Effect.gen(function* () {
      yield* runReconcile();
      yield* Stream.merge(
        Stream.merge(Stream.fromPubSub(wakes), Stream.tick(RECONCILE_INTERVAL)).pipe(
          Stream.as(undefined),
        ),
        terms.changes.pipe(Stream.map((transition) => transition)),
      ).pipe(Stream.runForEach((hint) => runReconcile(hint)));
    }),
  );

  const readState = Effect.map(
    Effect.zip(
      terms
        .read(CoordinatorTerm.FLEET_TERM_KEY)
        .pipe(Effect.orElseSucceed(() => ({ term: 0, coordinatorId: null }))),
      // Session reads degrade to no entry rather than dying the board stream; the next wake retries.
      currentSession.pipe(Effect.orElseSucceed(() => null)),
    ),
    ([snapshot, session]) => ({
      coordinatorId:
        snapshot.coordinatorId === null ? null : EnvironmentId.make(snapshot.coordinatorId),
      sessionThreadId: session?.threadId ?? null,
    }),
  );
  const subscribe = readState.pipe(
    Effect.map((initial) =>
      Stream.concat(
        Stream.make(initial),
        Stream.fromPubSub(wakes).pipe(Stream.mapEffect(() => readState)),
      ).pipe(
        Stream.changesWith(
          (left, right) =>
            left.coordinatorId === right.coordinatorId &&
            left.sessionThreadId === right.sessionThreadId,
        ),
      ),
    ),
  );

  return FleetCoordinatorSessions.of({
    currentSession,
    predecessorDigest,
    reconcile,
    changes: Stream.fromPubSub(wakes),
    subscribe,
  });
});

// The explicit type caps inference depth where the server composes its whole graph;
// unannotated, composing this layer degrades runServer's effect to `any` and floods
// unrelated CLI files with TS377030.
export const layer: Layer.Layer<
  FleetCoordinatorSessions | CoordinatorTerm.CoordinatorTerm,
  CoordinatorTerm.CoordinatorTermStorageError | import("effect/sql/SqlError").SqlError,
  | import("../config.ts").ServerConfig
  | Orchestrator.OrchestratorV2
  | ProjectionStore.ProjectionStoreV2
  | ThreadLaunch.ThreadLaunchService
  | ManagedProjectFolders.ManagedProjectFolders
  | ProviderRegistry.ProviderRegistry
  | PeerMcpClient.PeerMcpClient
  | ServerSettings.ServerSettingsService
  | ServerEnvironment.ServerEnvironment
  | ServerEnvironment.ServerEnvironmentIdentity
> = Layer.effect(FleetCoordinatorSessions, make).pipe(
  Layer.provideMerge(CoordinatorTerm.layer),
  Layer.provide(LedgerDb.layer),
);

/** Term tests compose the toolkit without the orchestration runtime; sessions stay empty. */
export const layerForTest = Layer.succeed(
  FleetCoordinatorSessions,
  FleetCoordinatorSessions.of({
    currentSession: Effect.succeed(null),
    predecessorDigest: Effect.succeed({
      threadId: null,
      label: null,
      title: null,
      sessionRun: null,
      lastProgress: null,
      branch: null,
    }),
    reconcile: Effect.fn("FleetCoordinatorSessions.reconcile.test")(() => Effect.void),
    changes: Stream.never,
    subscribe: Effect.succeed(Stream.never),
  }),
);
