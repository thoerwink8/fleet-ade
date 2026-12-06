// @effect-diagnostics nodeBuiltinImport:off - the fixture repository is set up with plain git.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Checkpoint,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironmentTestkit from "../environment/ServerEnvironment.testkit.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-rewind-undo-",
});
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are replaced per test"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatformTest),
    ),
  ),
);
const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
  // A second instance over the same repositories, to act as the next turn's baseline would.
  CheckpointService.layer.pipe(Layer.provide(IdAllocator.layer)),
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(ServerEnvironmentTestkit.layerTestIdentity("environment-rewind-undo")),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(
    Layer.mock(GitWorkflow.GitWorkflowService)({
      pruneWorktrees: () => Effect.void,
      createWorktree: () => Effect.succeed({} as never),
    }),
  ),
  Layer.provide(Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone })),
  Layer.provide(layerPlatformTest),
);

function git(cwd: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr?.trim()}`);
  }
  return result.stdout.trim();
}

const refExists = (cwd: string, ref: string) =>
  NodeChildProcess.spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd }).status === 0;
const undoRefs = (cwd: string) =>
  git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/rewind-undo"]);

const HEAD_AFTER_REWIND = { driver, nativeId: "head-after-rewind", strength: "weak" as const };

/**
 * A thread in a Git workspace with two finished turns. Provider turns are fixture boundaries;
 * checkpoint capture, rewind, undo and their cleanup run for real against the repository.
 */
const setup = (input: {
  readonly name: string;
  readonly projectDirectory?: boolean;
  readonly undoRollback?: ProviderAdapter.ProviderAdapterV2SessionRuntime["undoRollback"];
  readonly providerCannotUndo?: boolean;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-rewind-undo-${input.name}-` }),
    );
    git(cwd, ["init", "--quiet"]);
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    git(cwd, ["config", "commit.gpgsign", "false"]);
    const write = (file: string, text: string) =>
      fileSystem.writeFileString(path.join(cwd, file), text);
    const read = (file: string) =>
      fileSystem.readFileString(path.join(cwd, file)).pipe(Effect.orElseSucceed(() => null));
    yield* write("a.txt", "base\n");
    git(cwd, ["add", "a.txt"]);
    git(cwd, ["commit", "--quiet", "-m", "base"]);

    const rollbackThread = vi.fn(
      ({ providerThread, retainUndo }: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
        Effect.succeed({
          providerThread: { ...providerThread, nativeConversationHeadRef: HEAD_AFTER_REWIND },
          providerTurns: [],
          messages: [],
          runtimeRequests: [],
          ...(retainUndo === true ? { rollbackUndo: {} } : {}),
        }),
    );
    const undoRollback = vi.fn(
      input.undoRollback ??
        (({ providerThreadBefore }: ProviderAdapter.ProviderAdapterV2UndoRollbackInput) =>
          Effect.succeed({ ...providerThreadBefore, status: "idle" as const })),
    );
    const open = vi.spyOn(sessions, "open").mockReturnValue(
      Effect.succeed({
        rollbackThread,
        ...(input.providerCannotUndo === true ? {} : { undoRollback }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => open.mockRestore()));

    const threadId = ThreadId.make(`rewind-undo-${input.name}`);
    const projectId = ProjectId.make(`rewind-undo-project-${input.name}`);
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Rewind undo",
        workspaceRoot: cwd,
        defaultModelSelection: null,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create-${input.name}`),
      createdBy: "user",
      creationSource: "web",
      threadId,
      projectId,
      title: "Rewind undo",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.projectDirectory === true ? null : cwd,
    });

    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${input.name}-${name}`),
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId: MessageId.make(`${input.name}-${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });

    /** Sends a turn whose agent writes `files`, then finishes it and captures its checkpoint. */
    const completeTurn = (name: string, files: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        yield* send(name);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.find(
          (candidate) => candidate.userMessageId === `${input.name}-${name}`,
        )!;
        const node = projection.nodes.find((candidate) => candidate.id === run.rootNodeId)!;
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "provider turns are fixture boundaries",
        });
        for (const [file, text] of Object.entries(files)) yield* write(file, text);
        const now = yield* DateTime.now;
        const commandId = CommandId.make(`${input.name}-${name}-complete`);
        yield* eventSink.writeWithEffects({
          commandId,
          events: [
            {
              id: EventId.make(`${input.name}-${name}-run`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "waiting", startedAt: now },
            },
            {
              id: EventId.make(`${input.name}-${name}-node`),
              type: "node.updated",
              threadId,
              runId: run.id,
              nodeId: node.id,
              occurredAt: now,
              payload: { ...node, status: "completed", completedAt: now },
            },
            {
              id: EventId.make(`${input.name}-${name}-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${input.name}-${name}-turn`),
                providerThreadId: run.providerThreadId!,
                nodeId: node.id,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: run.ordinal,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
          effects: [
            {
              id: `${input.name}-${name}-capture`,
              commandId,
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: node.checkpointScopeId!,
              },
            },
          ],
        });
        yield* worker.drain();
        const captured = yield* orchestrator.getThreadProjection(threadId);
        return {
          run: captured.runs.find((candidate) => candidate.id === run.id)!,
          checkpoint: captured.checkpoints.find((candidate) => candidate.runId === run.id)!,
        };
      });

    const first = yield* completeTurn("first", { "a.txt": "one\n" });
    const second = yield* completeTurn("second", { "a.txt": "two\n", "b.txt": "new\n" });
    assert.equal(first.checkpoint.status, input.projectDirectory === true ? "ready" : "ready");
    assert.equal(second.run.status, "completed");

    const rewind = (name: string, checkpoint: OrchestrationV2Checkpoint) =>
      Effect.gen(function* () {
        const commandId = CommandId.make(`${input.name}-${name}`);
        yield* orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId: checkpoint.id,
          scopeId: checkpoint.scopeId,
          restoreFiles: input.projectDirectory !== true,
        });
        yield* worker.drain();
        return commandId;
      });
    const undo = (name: string, requestId: CommandId) =>
      orchestrator.dispatch({
        type: "checkpoint.rollback.undo",
        commandId: CommandId.make(`${input.name}-${name}`),
        threadId,
        requestId,
      });
    /** Records a later turn straight to the event log, as work the undo's own checks must see. */
    const seedLaterRun = (name: string, status: "running" | "completed") =>
      Effect.gen(function* () {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const second = projection.runs.find((run) => run.id === secondRunId)!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${input.name}-${name}-run`),
              type: "run.created",
              threadId,
              runId: RunId.make(`${input.name}-${name}`),
              occurredAt: now,
              payload: {
                ...second,
                id: RunId.make(`${input.name}-${name}`),
                ordinal: second.ordinal + 1,
                status,
                completedAt: status === "completed" ? now : null,
              },
            },
          ],
        });
      });
    const secondRunId = second.run.id;
    const effectOrder = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} ORDER BY rowid
      `;
      return rows.map((row) => row.effect_type);
    });

    return {
      orchestrator,
      eventSink,
      projectId,
      seedLaterRun,
      outbox,
      worker,
      cwd,
      threadId,
      write,
      read,
      first,
      second,
      send,
      completeTurn,
      rewind,
      undo,
      effectOrder,
      rollbackThread,
      undoRollback,
      projection: orchestrator.getThreadProjection(threadId),
    };
  });

it.layer(Layer.merge(layerTest, NodeServices.layer))("rewind undo", (it) => {
  it.effect(
    "puts turns, checkpoints, kept refs and every file back, and the next turn continues",
    () =>
      Effect.gen(function* () {
        const t = yield* setup({ name: "full" });
        // Edits made after the last turn: one uncommitted, one untracked.
        yield* t.write("a.txt", "two edited\n");
        yield* t.write("c.txt", "draft\n");
        const before = yield* t.projection;
        const providerThreadBefore = before.providerThreads.find(
          (candidate) => candidate.id === before.thread.activeProviderThreadId,
        )!;
        const secondRun = before.runs.find((run) => run.id === t.second.run.id)!;

        const requestId = yield* t.rewind("rewind", t.first.checkpoint);
        const rewound = yield* t.projection;
        assert.equal(yield* t.read("a.txt"), "one\n");
        assert.isNull(yield* t.read("b.txt"));
        assert.isNull(yield* t.read("c.txt"));
        assert.equal(rewound.runs.find((run) => run.id === secondRun.id)?.status, "rolled_back");
        assert.equal(
          rewound.checkpoints.find((checkpoint) => checkpoint.id === t.second.checkpoint.id)
            ?.status,
          "stale",
        );
        // The later checkpoint's ref is kept while the rewind can be undone.
        assert.isTrue(refExists(t.cwd, t.second.checkpoint.ref));
        assert.equal(rewound.thread.rewindUndo?.requestId, requestId);
        assert.equal(rewound.thread.rewindUndo?.files.type, "snapshot");
        assert.equal(t.rollbackThread.mock.calls[0]![0].retainUndo, true);

        yield* t.undo("undo", requestId);
        assert.equal(
          (yield* t.projection).thread.rollbackUndoInProgressRequestId,
          requestId,
          "the undo is marked in its own commit",
        );
        yield* t.worker.drain();

        const undone = yield* t.projection;
        assert.equal(yield* t.read("a.txt"), "two edited\n");
        assert.equal(yield* t.read("b.txt"), "new\n");
        assert.equal(yield* t.read("c.txt"), "draft\n");
        assert.deepEqual(
          undone.runs.find((run) => run.id === secondRun.id),
          secondRun,
        );
        assert.equal(
          undone.checkpoints.find((checkpoint) => checkpoint.id === t.second.checkpoint.id)?.status,
          "ready",
        );
        assert.isTrue(refExists(t.cwd, t.second.checkpoint.ref));
        assert.equal(undoRefs(t.cwd), "", "the snapshot is deleted once undone");
        const providerThread = undone.providerThreads.find(
          (candidate) => candidate.id === undone.thread.activeProviderThreadId,
        )!;
        assert.equal(providerThread.id, providerThreadBefore.id);
        assert.deepEqual(
          providerThread.nativeConversationHeadRef,
          providerThreadBefore.nativeConversationHeadRef,
        );
        assert.equal(
          t.undoRollback.mock.calls[0]![0].providerThread.nativeConversationHeadRef?.nativeId,
          HEAD_AFTER_REWIND.nativeId,
        );
        assert.isNull(undone.thread.rewindUndo);
        assert.isNull(undone.thread.rollbackUndoInProgressRequestId);
        assert.equal(undone.thread.rollbackUndoneRequestId, requestId);

        // Another device's undo of the same rewind succeeds without writing again.
        const again = yield* t.undo("undo-again", requestId);
        assert.deepEqual(again.storedEvents, []);
        assert.deepEqual(yield* t.outbox.listByCommandId(CommandId.make("full-undo-again")), []);

        // The next turn continues on the provider thread as it was before the rewind.
        yield* t.send("third");
        const continued = yield* t.projection;
        const third = continued.runs.find((run) => run.userMessageId === "full-third")!;
        assert.equal(third.providerThreadId, providerThreadBefore.id);
        assert.isAbove(third.ordinal, secondRun.ordinal);
      }),
  );

  it.effect(
    "a new turn ends the undo: its cleanup runs first and frees the ordinal the turn reuses",
    () =>
      Effect.gen(function* () {
        const t = yield* setup({ name: "new-turn" });
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const requestId = yield* t.rewind("rewind", t.first.checkpoint);
        const keptTree = git(t.cwd, ["rev-parse", `${t.second.checkpoint.ref}^{tree}`]);
        const sent = yield* t.send("third");
        assert.isTrue(
          sent.storedEvents.some(
            ({ event }) =>
              event.type === "thread.metadata-updated" && event.payload.rewindUndo === null,
          ),
        );
        const order = yield* t.effectOrder;
        const discardAt = order.lastIndexOf("rewind-undo.discard");
        assert.isAbove(discardAt, -1);
        assert.isAbove(order.lastIndexOf("provider-turn.start"), discardAt);

        yield* t.outbox.cancelUnsettled({
          threadId: t.threadId,
          effectTypes: ["provider-turn.start"],
          reason: "provider turns are fixture boundaries",
        });
        yield* t.worker.drain();
        assert.isFalse(refExists(t.cwd, t.second.checkpoint.ref));
        assert.equal(undoRefs(t.cwd), "");
        // The new turn's baseline takes the freed ordinal from the files as they are now.
        const scope = (yield* t.projection).checkpointScopes.find(
          (candidate) => candidate.id === t.second.checkpoint.scopeId,
        )!;
        yield* checkpoints.captureBaseline({
          scope,
          ordinalWithinScope: t.second.checkpoint.ordinalWithinScope,
        });
        const baselineTree = git(t.cwd, ["rev-parse", `${t.second.checkpoint.ref}^{tree}`]);
        assert.notEqual(baselineTree, keptTree);
        assert.equal(baselineTree, git(t.cwd, ["rev-parse", `${t.first.checkpoint.ref}^{tree}`]));

        const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
        assert.include(JSON.stringify(refused), "rewind-undo-unavailable");
      }),
  );

  it.effect("refuses an undo when files changed after the rewind and leaves them alone", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "files-changed" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.write("a.txt", "edited after the rewind\n");
      yield* t.undo("undo", requestId);
      yield* t.worker.drain();

      const projection = yield* t.projection;
      assert.equal(yield* t.read("a.txt"), "edited after the rewind\n");
      assert.isNull(yield* t.read("b.txt"));
      assert.deepEqual(projection.thread.rollbackUndoFailure, {
        requestId,
        code: "files-changed-since-rewind",
        message: "Files changed after the rewind, so it was not undone. Nothing was changed.",
      });
      assert.isNull(projection.thread.rollbackUndoInProgressRequestId);
      assert.equal(projection.thread.rewindUndo?.requestId, requestId);
      assert.equal(
        projection.runs.find((run) => run.id === t.second.run.id)?.status,
        "rolled_back",
      );
      assert.equal(t.undoRollback.mock.calls.length, 0);
      const [undoEffect] = yield* t.outbox.listByCommandId(CommandId.make("files-changed-undo"));
      assert.equal(undoEffect?.status, "succeeded", "a refusal is not retried");
    }),
  );

  it.effect(
    "in the project directory an undo puts back the conversation and touches no files",
    () =>
      Effect.gen(function* () {
        const t = yield* setup({ name: "project-directory", projectDirectory: true });
        const requestId = yield* t.rewind("rewind", t.first.checkpoint);
        const rewound = yield* t.projection;
        assert.deepEqual(rewound.thread.rewindUndo?.files, {
          type: "untouched",
          reason: "project-directory",
        });
        assert.equal(yield* t.read("a.txt"), "two\n", "a conversation-only rewind keeps files");
        yield* t.write("a.txt", "edited after the rewind\n");

        yield* t.undo("undo", requestId);
        yield* t.worker.drain();

        const undone = yield* t.projection;
        assert.equal(undone.thread.rollbackUndoneRequestId, requestId);
        assert.equal(undone.runs.find((run) => run.id === t.second.run.id)?.status, "completed");
        assert.equal(yield* t.read("a.txt"), "edited after the rewind\n");
        assert.equal(undoRefs(t.cwd), "");
      }),
  );

  it.effect("a provider that cannot undo rewinds as before and refuses the undo", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "provider-cannot-undo", providerCannotUndo: true });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      const rewound = yield* t.projection;
      assert.equal(yield* t.read("a.txt"), "one\n");
      assert.isUndefined(t.rollbackThread.mock.calls[0]![0].retainUndo);
      // Nothing is kept: the later checkpoint's ref goes at the rewind, as it always did.
      assert.isFalse(refExists(t.cwd, t.second.checkpoint.ref));
      assert.equal(undoRefs(t.cwd), "");
      assert.deepEqual(rewound.thread.rewindUndo?.provider, { type: "unsupported" });
      assert.deepEqual(rewound.thread.rewindUndo?.files, { type: "untouched", reason: "not-kept" });

      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "provider-unsupported");
    }),
  );

  it.effect("a rewind whose snapshot cannot be taken fails before it changes anything", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "snapshot-fails" });
      yield* t.write("c.txt", "draft\n");
      // A file where the snapshot refs' folder must go makes Git refuse to write them.
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const blocker = path.join(t.cwd, ".git", "refs", "t3", "orchestration-v2", "rewind-undo");
      yield* fileSystem.writeFileString(blocker, "not a folder\n");

      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      const projection = yield* t.projection;
      assert.equal(t.rollbackThread.mock.calls.length, 0);
      assert.equal(yield* t.read("a.txt"), "two\n");
      assert.equal(yield* t.read("b.txt"), "new\n");
      assert.equal(yield* t.read("c.txt"), "draft\n");
      assert.equal(projection.runs.find((run) => run.id === t.second.run.id)?.status, "completed");
      assert.equal(
        projection.checkpoints.find((checkpoint) => checkpoint.id === t.second.checkpoint.id)
          ?.status,
        "ready",
      );
      assert.isTrue(refExists(t.cwd, t.second.checkpoint.ref));
      assert.isUndefined(projection.thread.rewindUndo ?? undefined);
      assert.notEqual(projection.thread.rollbackCompletedRequestId, requestId);
    }),
  );
  it.effect("an undo asked for after its window is refused as expired", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "expired" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* TestClock.adjust("61 seconds");
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "rewind-undo-expired");
      assert.equal(t.undoRollback.mock.calls.length, 0);
    }),
  );

  it.effect("the startup sweep ends expired undos and deletes what they kept", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "startup-sweep" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      const undo = (yield* t.projection).thread.rewindUndo!;
      assert.equal(undo.files.type, "snapshot");
      const snapshotRef = undo.files.type === "snapshot" ? undo.files.ref : "";
      assert.isTrue(refExists(t.cwd, snapshotRef));

      yield* t.orchestrator.expireRewindUndos;
      assert.equal(
        (yield* t.projection).thread.rewindUndo?.requestId,
        requestId,
        "an undo in its window stays",
      );

      yield* TestClock.adjust("61 seconds");
      assert.isAtLeast(yield* t.orchestrator.expireRewindUndos, 1);
      assert.isNull((yield* t.projection).thread.rewindUndo);
      yield* t.worker.drain();
      assert.isFalse(refExists(t.cwd, snapshotRef));
      assert.isFalse(refExists(t.cwd, t.second.checkpoint.ref));
      assert.equal(undoRefs(t.cwd), "");
    }),
  );

  it.effect("refuses an undo while a turn is running", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "busy" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.seedLaterRun("running", "running");
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "thread-busy");
      assert.isNull((yield* t.projection).thread.rollbackUndoInProgressRequestId ?? null);
    }),
  );

  it.effect("refuses an undo when the thread has newer turns than the rewind", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "newer" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.seedLaterRun("newer", "completed");
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "newer turns");
      assert.isNull((yield* t.projection).thread.rollbackUndoInProgressRequestId ?? null);
    }),
  );

  it.effect("while an undo runs, other work on the thread waits and the undo completes", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "undoing" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.undo("undo", requestId);

      // A second device asking for the same undo is answered by the one under way.
      const again = yield* t.undo("undo-again", requestId);
      assert.deepEqual(again.storedEvents, []);
      assert.deepEqual(yield* t.outbox.listByCommandId(CommandId.make("undoing-undo-again")), []);

      const sent = yield* t.send("third").pipe(Effect.flip);
      assert.include(JSON.stringify(sent), "pending-rollback");
      const moved = yield* t.orchestrator
        .dispatch({
          type: "thread.project.move",
          commandId: CommandId.make("undoing-move"),
          threadId: t.threadId,
          projectId: ProjectId.make("undoing-elsewhere"),
          worktreePath: t.cwd,
          expectedProjectId: t.projectId,
          expectedWorktreePath: t.cwd,
        })
        .pipe(Effect.flip);
      assert.include(JSON.stringify(moved), "rollback-in-progress");
      const rewound = yield* t.orchestrator
        .dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("undoing-rewind-again"),
          threadId: t.threadId,
          checkpointId: t.first.checkpoint.id,
          scopeId: t.first.checkpoint.scopeId,
          restoreFiles: true,
        })
        .pipe(Effect.flip);
      assert.include(JSON.stringify(rewound), "rollback-already-pending");
      const deleted = yield* t.orchestrator
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make("undoing-delete"),
          threadId: t.threadId,
        })
        .pipe(Effect.flip);
      assert.include(JSON.stringify(deleted), "thread-busy");
      const switched = yield* t.orchestrator
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("undoing-model"),
          threadId: t.threadId,
          modelSelection: { ...modelSelection, model: "gpt-5.5" },
        })
        .pipe(Effect.flip);
      assert.include(JSON.stringify(switched), "thread-busy");

      yield* t.worker.drain();
      const undone = yield* t.projection;
      assert.equal(undone.thread.rollbackUndoneRequestId, requestId);
      assert.isNull(undone.thread.deletedAt);
      assert.equal(undone.thread.modelSelection.model, modelSelection.model);
      assert.equal(undone.runs.find((run) => run.id === t.second.run.id)?.status, "completed");
      assert.equal(yield* t.read("a.txt"), "two\n");
      assert.equal(yield* t.read("b.txt"), "new\n");
    }),
  );

  it.effect("a write that ends an undo under way leaves files and records both rewound", () =>
    Effect.gen(function* () {
      const midUndo: { effect: Effect.Effect<void> } = { effect: Effect.void };
      const t = yield* setup({
        name: "ended-mid-undo",
        undoRollback: ({ providerThreadBefore }) =>
          midUndo.effect.pipe(Effect.as({ ...providerThreadBefore, status: "idle" as const })),
      });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      // Something the command guard cannot hold ends the undo while it runs.
      midUndo.effect = Effect.gen(function* () {
        const thread = (yield* t.projection).thread;
        const now = yield* DateTime.now;
        yield* t.eventSink.write({
          events: [
            {
              id: EventId.make("ended-mid-undo-cleared"),
              type: "thread.metadata-updated",
              threadId: t.threadId,
              occurredAt: now,
              payload: { ...thread, rewindUndo: null, updatedAt: now },
            },
          ],
        });
      }).pipe(Effect.orDie);
      yield* t.undo("undo", requestId);
      yield* t.worker.drain();

      const projection = yield* t.projection;
      assert.equal(t.undoRollback.mock.calls.length, 1, "the undo got as far as the files");
      assert.equal(yield* t.read("a.txt"), "one\n");
      assert.isNull(yield* t.read("b.txt"));
      assert.equal(
        projection.runs.find((run) => run.id === t.second.run.id)?.status,
        "rolled_back",
      );
      assert.notEqual(projection.thread.rollbackUndoneRequestId, requestId);
      assert.equal(projection.thread.rollbackUndoFailure?.code, "rewind-undo-unavailable");
      assert.isNull(projection.thread.rollbackUndoInProgressRequestId);
    }),
  );

  it.effect("rewinding again ends the first undo and deletes what it kept", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "rewind-again" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      const undo = (yield* t.projection).thread.rewindUndo!;
      const snapshotRef = undo.files.type === "snapshot" ? undo.files.ref : "";
      assert.isTrue(refExists(t.cwd, snapshotRef));

      const againId = yield* t.rewind("rewind-again", t.first.checkpoint);
      assert.isFalse(refExists(t.cwd, snapshotRef));
      assert.isFalse(refExists(t.cwd, t.second.checkpoint.ref));
      assert.equal((yield* t.projection).thread.rewindUndo?.requestId, againId);
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "rewind-undo-unavailable");
    }),
  );

  it.effect("deleting the thread ends the undo and deletes what it kept", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "deleted" });
      yield* t.rewind("rewind", t.first.checkpoint);
      assert.notEqual(undoRefs(t.cwd), "");
      yield* t.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("deleted-delete"),
        threadId: t.threadId,
      });
      assert.isNull((yield* t.projection).thread.rewindUndo);
      yield* t.worker.drain();
      assert.equal(undoRefs(t.cwd), "");
      assert.isFalse(refExists(t.cwd, t.second.checkpoint.ref));
    }),
  );

  it.effect("changing the model ends the undo: the undo would reopen the provider with it", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "model-changed" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model-changed-model"),
        threadId: t.threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      assert.isNull((yield* t.projection).thread.rewindUndo);
      yield* t.worker.drain();
      assert.equal(undoRefs(t.cwd), "");
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "rewind-undo-unavailable");
    }),
  );

  it.effect("switching provider ends the undo", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "provider-switched" });
      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      yield* t.orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("provider-switched-switch"),
        threadId: t.threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      assert.isNull((yield* t.projection).thread.rewindUndo);
      yield* t.worker.drain();
      assert.equal(undoRefs(t.cwd), "");
      const refused = yield* t.undo("undo", requestId).pipe(Effect.flip);
      assert.include(JSON.stringify(refused), "rewind-undo-unavailable");
    }),
  );

  it.effect("a retried rewind keeps the snapshot it took before it changed the files", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "retried" });
      yield* t.write("a.txt", "two edited\n");
      const write = t.eventSink.write;
      let failures = 0;
      const spy = vi.spyOn(t.eventSink, "write").mockImplementation((input) => {
        // The rewind's commit fails once, after its files were already restored.
        if (
          failures === 0 &&
          input.events.some(
            (event) => event.type === "thread.metadata-updated" && event.payload.rewindUndo != null,
          )
        ) {
          failures += 1;
          return Effect.die("injected commit failure");
        }
        return write(input);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

      const requestId = yield* t.rewind("rewind", t.first.checkpoint);
      assert.equal(failures, 1);
      assert.equal(yield* t.read("a.txt"), "one\n", "the first attempt restored the files");
      assert.isNull((yield* t.projection).thread.rewindUndo ?? null);
      yield* TestClock.adjust("30 seconds");
      yield* t.worker.drain();
      assert.equal((yield* t.projection).thread.rewindUndo?.requestId, requestId);

      yield* t.undo("undo", requestId);
      yield* t.worker.drain();
      assert.equal((yield* t.projection).thread.rollbackUndoneRequestId, requestId);
      assert.equal(yield* t.read("a.txt"), "two edited\n");
      assert.equal(yield* t.read("b.txt"), "new\n");
    }),
  );

  it.effect("a rewind that finally fails deletes its snapshot", () =>
    Effect.gen(function* () {
      const t = yield* setup({ name: "finally-fails" });
      const write = t.eventSink.write;
      const spy = vi
        .spyOn(t.eventSink, "write")
        .mockImplementation((input) =>
          input.events.some(
            (event) => event.type === "thread.metadata-updated" && event.payload.rewindUndo != null,
          )
            ? Effect.die("injected commit failure")
            : write(input),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

      yield* t.rewind("rewind", t.first.checkpoint);
      assert.notEqual(undoRefs(t.cwd), "", "a retry still needs the snapshot");
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* TestClock.adjust("30 seconds");
        yield* t.worker.drain();
      }
      const projection = yield* t.projection;
      assert.isNotNull(projection.thread.rollbackFailure ?? null);
      assert.isNull(projection.thread.rewindUndo ?? null);
      assert.equal(undoRefs(t.cwd), "");
    }),
  );
});
