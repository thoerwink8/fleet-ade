import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread seals"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-seal" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const projectId = ProjectId.make("project:seal");

const createThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  title: string,
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${threadId}`),
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });

const sendText = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  messageId: string,
  text: string,
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send-${messageId}`),
    threadId,
    messageId: MessageId.make(messageId),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });

const sealThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  commandId: string,
) =>
  orchestrator.dispatch({
    type: "thread.seal",
    commandId: CommandId.make(commandId),
    threadId,
  });

it.effect("a sealed thread refuses new messages and a repeat seal is a no-op", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:seal-home");
    yield* createThread(orchestrator, threadId, "Seal home");

    const sealed = yield* sealThread(orchestrator, threadId, "seal-home-1");
    assert.deepEqual(
      sealed.storedEvents.map((stored) => stored.event.type),
      ["thread.sealed"],
    );
    const sealedEvent = sealed.storedEvents[0]?.event;
    assert.equal(sealedEvent?.threadId, threadId);
    const afterSeal = yield* projections.getThreadProjection(threadId);
    assert.isNotNull(afterSeal.thread.sealedAt ?? null);
    assert.equal(
      afterSeal.thread.sealedAt === undefined
        ? "unsealed"
        : DateTime.toEpochMillis(afterSeal.thread.sealedAt),
      sealedEvent === undefined ? "no-event" : DateTime.toEpochMillis(sealedEvent.occurredAt),
    );

    // The shell is what clients render the read-only bar from: snapshot rows, single-thread
    // reads and the in-memory delta shell must all carry the seal.
    const sealedAtMillis =
      sealedEvent === undefined ? 0 : DateTime.toEpochMillis(sealedEvent.occurredAt);
    const listed = (yield* projections.getShellSnapshot()).threads.find(
      (row) => row.id === threadId,
    );
    for (const shell of [
      yield* projections.getThreadShell(threadId),
      listed,
      ProjectionStore.threadShellFromProjection(afterSeal),
    ]) {
      assert.equal(
        shell?.sealedAt === undefined ? "unsealed" : DateTime.toEpochMillis(shell.sealedAt),
        sealedAtMillis,
      );
    }

    yield* TestClock.adjust("1 second");
    const resealed = yield* sealThread(orchestrator, threadId, "seal-home-2");
    assert.lengthOf(resealed.storedEvents, 0);

    const refused = yield* sendText(orchestrator, threadId, "seal-late", "late").pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorThreadSealedError");
    assert.lengthOf((yield* projections.getThreadProjection(threadId)).runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a writer replaying pre-seal state cannot reopen the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:seal-stale");
    yield* createThread(orchestrator, threadId, "Seal stale");
    yield* sealThread(orchestrator, threadId, "seal-stale-1");
    const sealedAt = (yield* projections.getThread(threadId)).sealedAt;
    assert.isNotNull(sealedAt ?? null);

    // A writer replaying pre-seal state (an old server's event, or a direct apply)
    // must not reopen the thread.
    const stale = yield* projections.getThread(threadId);
    const now = yield* DateTime.now;
    const { sealedAt: _sealedAt, ...withoutSeal } = stale;
    yield* projections.apply({
      id: EventId.make("event:seal-stale-metadata"),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: now,
      payload: withoutSeal,
    });
    const after = yield* projections.getThreadProjection(threadId);
    assert.equal(after.thread.sealedAt?.toString(), sealedAt?.toString());
    const refused = yield* sendText(orchestrator, threadId, "seal-stale-late", "late").pipe(
      Effect.flip,
    );
    assert.equal(refused._tag, "OrchestratorThreadSealedError");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sealing a deleted thread is rejected", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:seal-deleted");
    yield* createThread(orchestrator, threadId, "Seal deleted");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-seal-target"),
      threadId,
    });
    const refused = yield* sealThread(orchestrator, threadId, "seal-deleted-1").pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorDispatchError");
  }).pipe(Effect.provide(layerTest)),
);
