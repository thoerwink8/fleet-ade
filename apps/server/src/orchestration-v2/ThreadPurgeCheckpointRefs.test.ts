// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  NodeId,
  type OrchestrationV2CheckpointScope,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for purge ref tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  ProviderReplayHarness.makeReplayServerConfig("purge-checkpoint-refs").pipe(Effect.orDie),
).pipe(Layer.provide(NodeServices.layer));

const layerDatabase = SqlitePersistence.layerMemory;

const layerVcsProcess = VcsProcess.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerCheckpointService = CheckpointService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(layerVcsProcess),
            Layer.provide(layerConfig),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
      IdAllocator.layer,
      NodeCrypto.layer,
    ),
  ),
);

const layerHarness = ProviderReplayHarness.layerWithRegistry(
  { name: "purge-checkpoint-refs" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);

const layerTest = Layer.mergeAll(
  layerDatabase,
  layerConfig,
  Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provide(layerDatabase)),
  layerHarness,
  layerCheckpointService,
  layerVcsProcess,
  NodeServices.layer,
).pipe(
  Layer.provideMerge(
    ResourceCleanupService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerConfig,
          Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            deleteForThread: () => Effect.void,
          }),
        ),
      ),
    ),
  ),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.use((process) =>
    process.run({
      operation: "ThreadPurgeCheckpointRefs.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 20_000,
    }),
  ).pipe(Effect.map((result) => result.stdout.trim()));

const initRepo = Effect.fn("test.purgeRefs.initRepo")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-purge-refs-" });
  yield* git(cwd, ["init"]);
  yield* git(cwd, ["config", "user.email", "test@test.com"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* fileSystem.writeFileString(NodePath.join(cwd, "README.md"), "# test\n");
  yield* git(cwd, ["add", "."]);
  yield* git(cwd, ["commit", "-m", "initial commit"]);
  return cwd;
});

/** Every ref this feature may own, as `git` sees it. Branches and tags are outside it. */
const t3Refs = (cwd: string) =>
  git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/"]).pipe(
    Effect.map((out) => out.split("\n").filter((line) => line.length > 0)),
  );

const scopeFor = (name: string, cwd: string): OrchestrationV2CheckpointScope => ({
  id: CheckpointScopeId.make(`scope:${name}`),
  threadId: ThreadId.make(`thread:${name}`),
  runId: null,
  nodeId: NodeId.make(`node:${name}`),
  parentScopeId: null,
  providerThreadId: null,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd,
  createdAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
});

/** A thread with a scope row, a baseline checkpoint ref and an undo snapshot ref, as a run leaves them. */
const createThreadWithRefs = Effect.fn("test.purgeRefs.createThreadWithRefs")(function* (
  name: string,
  cwd: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${name}`),
    threadId,
    projectId: ProjectId.make("project:purge-refs"),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const scope = scopeFor(name, cwd);
  yield* sql`
    INSERT INTO orchestration_v2_projection_checkpoint_scopes (
      scope_id, thread_id, run_id, node_id, parent_scope_id, provider_thread_id, kind,
      ordinal_within_parent, advances_app_run_count, created_at, payload_json
    ) VALUES (
      ${scope.id}, ${threadId}, NULL, ${scope.nodeId}, NULL, NULL, 'root_run', 0, 1,
      '2026-11-01T00:00:00.000Z', ${JSON.stringify({ cwd })}
    )
  `;
  yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
  yield* checkpoints.captureRewindUndoSnapshot({
    scope,
    requestId: CommandId.make(`rewind-${name}`),
  });
  return { threadId, scope };
});

const purge = Effect.fn("test.purgeRefs.purge")(function* (threadId: ThreadId, key: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.delete",
    commandId: CommandId.make(`delete-${key}`),
    threadId,
  });
  yield* orchestrator.dispatch({
    type: "thread.purge",
    commandId: CommandId.make(`purge-${key}`),
    threadId,
  });
});

it.effect(
  "a purged thread's checkpoint and undo refs go; other threads' refs and branches stay",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));
      const cwd = yield* initRepo();
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* createThreadWithRefs("other", cwd);
      // Baseline checkpoint and undo snapshot per thread.
      const otherRefs = yield* t3Refs(cwd);
      assert.lengthOf(otherRefs, 2);
      const mine = yield* createThreadWithRefs("mine", cwd);
      assert.lengthOf(yield* t3Refs(cwd), 4);
      const branchesBefore = yield* git(cwd, ["for-each-ref", "refs/heads/"]);

      yield* purge(mine.threadId, "mine");
      yield* worker.drain();

      assert.deepEqual(yield* t3Refs(cwd), otherRefs);
      assert.equal(yield* git(cwd, ["for-each-ref", "refs/heads/"]), branchesBefore);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a scope another thread's node still names keeps its refs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));
    const cwd = yield* initRepo();
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;
    const owner = yield* createThreadWithRefs("owner", cwd);
    const reader = yield* createThreadWithRefs("reader", cwd);
    yield* sql`
      INSERT INTO orchestration_v2_projection_nodes (
        node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, checkpoint_scope_id,
        payload_json
      ) VALUES (
        'node:reader-shares', ${reader.threadId}, NULL, NULL, 'node:reader-shares', 'root',
        'completed', ${owner.scope.id}, '{}'
      )
    `;

    yield* purge(owner.threadId, "owner");
    yield* worker.drain();

    // The owner's refs stay for the reader; only the reader's own scope is untouched too.
    assert.lengthOf(yield* t3Refs(cwd), 4);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a scope a recently deleted thread's checkpoint still uses keeps its refs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));
    const cwd = yield* initRepo();
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const owner = yield* createThreadWithRefs("owner-cp", cwd);
    const trashed = yield* createThreadWithRefs("trashed-cp", cwd);
    yield* sql`
      INSERT INTO orchestration_v2_projection_checkpoints (
        checkpoint_id, thread_id, scope_id, run_id, node_id, parent_checkpoint_id,
        ordinal_within_scope, app_run_ordinal, status, captured_at, payload_json
      ) VALUES (
        'checkpoint:trashed-shares', ${trashed.threadId}, ${owner.scope.id}, NULL, 'node:x', NULL,
        7, NULL, 'ready', '2026-11-01T00:00:00.000Z', '{}'
      )
    `;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-trashed-cp"),
      threadId: trashed.threadId,
    });

    yield* purge(owner.threadId, "owner-cp");
    yield* worker.drain();

    assert.lengthOf(yield* t3Refs(cwd), 4);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("scopes shared only among threads purged together are not left behind", () =>
  Effect.gen(function* () {
    const cwd = yield* initRepo();
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const owner = yield* createThreadWithRefs("cascade-owner", cwd);
    const member = yield* createThreadWithRefs("cascade-member", cwd);
    yield* sql`
      INSERT INTO orchestration_v2_projection_nodes (
        node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, checkpoint_scope_id,
        payload_json
      ) VALUES (
        'node:member-shares', ${member.threadId}, NULL, NULL, 'node:member-shares', 'root',
        'completed', ${owner.scope.id}, '{}'
      )
    `;
    assert.deepEqual(yield* projections.getThreadPurgeCheckpointScopes(owner.threadId, []), []);
    assert.deepEqual(
      yield* projections.getThreadPurgeCheckpointScopes(owner.threadId, [member.threadId]),
      [{ scopeId: owner.scope.id, cwd }],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a failing ref delete leaves the purge committed and retries until it works", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));
    const fileSystem = yield* FileSystem.FileSystem;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    // The workspace exists but is not a repository yet, so Git fails; it is not "gone".
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-purge-refs-broken-" });
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:flaky");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-flaky"),
      threadId,
      projectId: ProjectId.make("project:purge-refs"),
      title: "flaky",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const scope = scopeFor("flaky", cwd);
    yield* sql`
      INSERT INTO orchestration_v2_projection_checkpoint_scopes (
        scope_id, thread_id, run_id, node_id, parent_scope_id, provider_thread_id, kind,
        ordinal_within_parent, advances_app_run_count, created_at, payload_json
      ) VALUES (
        ${scope.id}, ${threadId}, NULL, ${scope.nodeId}, NULL, NULL, 'root_run', 0, 1,
        '2026-11-01T00:00:00.000Z', ${JSON.stringify({ cwd })}
      )
    `;

    yield* purge(threadId, "flaky");
    yield* worker.drain();

    const effects = yield* outbox.listByCommandId(CommandId.make("purge-flaky"));
    const refsEffect = effects.find((effect) => effect.request.type === "checkpoint-refs.purge");
    assert.equal(refsEffect?.status, "pending");
    assert.equal(refsEffect?.attemptCount, 1);
    // The purge itself finished: its other cleanup ran and the thread's rows are gone.
    assert.isTrue(
      effects
        .filter((effect) => effect.request.type !== "checkpoint-refs.purge")
        .every((effect) => effect.status === "succeeded"),
    );
    assert.deepEqual(yield* projections.getThreadPurgeCheckpointScopes(threadId, []), []);

    // The workspace becomes a repository holding the refs; the retry removes them.
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(NodePath.join(cwd, "README.md"), "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
    assert.lengthOf(yield* t3Refs(cwd), 1);
    yield* TestClock.adjust("1 second");
    yield* worker.drain();

    assert.deepEqual(yield* t3Refs(cwd), []);
    const settled = yield* outbox.listByCommandId(CommandId.make("purge-flaky"));
    assert.isTrue(settled.every((effect) => effect.status === "succeeded"));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a workspace that no longer exists has nothing to delete and does not fail", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00.000Z"));
    const fileSystem = yield* FileSystem.FileSystem;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const cwd = yield* initRepo();
    const gone = yield* createThreadWithRefs("gone", cwd);
    yield* fileSystem.remove(cwd, { recursive: true });

    yield* purge(gone.threadId, "gone");
    yield* worker.drain();

    const effects = yield* outbox.listByCommandId(CommandId.make("purge-gone"));
    assert.isTrue(effects.some((effect) => effect.request.type === "checkpoint-refs.purge"));
    assert.isTrue(effects.every((effect) => effect.status === "succeeded"));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
