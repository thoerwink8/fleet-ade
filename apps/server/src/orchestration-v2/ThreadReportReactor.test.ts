import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironmentTestkit from "../environment/ServerEnvironment.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadReportReactor from "./ThreadReportReactor.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread reports"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadReportReactor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ServerEnvironmentTestkit.layerTestIdentity("environment-report"),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-report" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
);

const creatorId = ThreadId.make("thread:report-creator");
const SENDERS = {
  creator: { createdBy: "agent", creationSource: "mcp", senderThreadId: creatorId },
  user: { createdBy: "user", creationSource: "web" },
  // The creator's task panel stamps what the user types there with the creator as sender.
  "user in the creator's panel": {
    createdBy: "user",
    creationSource: "web",
    senderThreadId: creatorId,
  },
  "another thread's agent": {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread:report-other"),
  },
} as const;
type Sender = keyof typeof SENDERS;

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const reactor = yield* ThreadReportReactor.ThreadReportReactor;
  const eventSink = yield* EventSink.EventSinkV2;

  const createThread = (
    threadId: ThreadId,
    title: string,
    creator?: { readonly reportsToCreator: boolean },
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:report"),
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(creator === undefined
        ? { createdBy: "user", creationSource: "web" }
        : {
            createdBy: "agent",
            creationSource: "mcp",
            creatorThreadId: creatorId,
            ...(creator.reportsToCreator ? { reportsToCreator: true } : {}),
          }),
    });

  /** Starts a run in the thread and returns it. */
  const send = Effect.fn("test.send")(function* (threadId: ThreadId, key: string, from: Sender) {
    const messageId = MessageId.make(`message:${threadId}:${key}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${key}`),
      threadId,
      messageId,
      text: `Work on ${key}`,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...SENDERS[from],
    });
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    return runs.find((run) => run.userMessageId === messageId)!;
  });

  /** Ends the run as a provider would have, and returns the event the reactor reads. */
  const end = Effect.fn("test.end")(function* (
    run: OrchestrationV2Run,
    status: OrchestrationV2Run["status"],
    wrote: { readonly reply?: string; readonly userSteer?: true } = {},
  ) {
    const now = yield* DateTime.now;
    const message = (role: "assistant" | "user", text: string) =>
      ({
        id: EventId.make(`event:${role}:${run.id}`),
        type: "message.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...(role === "assistant"
            ? { createdBy: "agent", creationSource: "provider" }
            : { createdBy: "user", creationSource: "web" }),
          id: MessageId.make(`message:${role}:${run.id}`),
          threadId: run.threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          role,
          text,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const ended = {
      id: EventId.make(`event:end:${run.id}`),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status, completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({
      events: [
        ...(wrote.reply === undefined ? [] : [message("assistant", wrote.reply)]),
        ...(wrote.userSteer === undefined ? [] : [message("user", "Do this instead")]),
        ended,
      ],
    });
    return ended;
  });

  const reports = projections
    .getThreadProjection(creatorId)
    .pipe(
      Effect.map(({ messages }) =>
        messages.filter((message) => message.notification?.source.kind === "thread_report"),
      ),
    );

  yield* createThread(creatorId, "Creator");
  return { orchestrator, projections, reactor, createThread, send, end, reports };
});

it.effect("tells the creator once for each run it started that finished or failed", () =>
  Effect.gen(function* () {
    const { reactor, createThread, send, end, reports } = yield* harness;
    const childId = ThreadId.make("thread:report-child");
    yield* createThread(childId, "Retry [limits]", { reportsToCreator: true });

    const reply = `${"The limit is three. ".repeat(30)}\nIt is set in payments.ts.`;
    const finished = yield* end(yield* send(childId, "first", "creator"), "completed", { reply });
    yield* reactor.handle(finished);
    yield* reactor.handle({ ...finished, id: EventId.make("event:ended-again") });
    const [first, ...others] = yield* reports;
    assert.lengthOf(others, 0);
    assert.deepEqual(first!.notification, {
      source: { kind: "thread_report", threadIds: [childId] },
      outcome: "completed",
      summary: 'Thread "Retry [limits]" finished',
    });
    assert.equal(first!.createdBy, "agent");
    assert.equal(first!.creationSource, "server");
    assert.include(
      first!.text,
      `Thread [Retry limits](t3-thread://v2/environment-report/${childId}) (threadId ${childId}) finished the run you started in it.`,
    );
    assert.include(first!.text, `Its last reply begins:\n> ${reply.slice(0, 400)}…\n\n`);
    assert.notInclude(first!.text, "payments.ts");

    const failed = yield* end(yield* send(childId, "second", "creator"), "failed");
    yield* reactor.handle(failed);
    const second = (yield* reports).at(-1)!;
    assert.lengthOf(yield* reports, 2);
    assert.equal(second.notification?.outcome, "failed");
    assert.include(second.text, "stopped with an error in the run you started in it.");
    assert.include(second.text, "It wrote no reply in that run.");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { reason: "the thread was not asked to report" },
  { reason: "the user started the run", from: "user" },
  { reason: "the user started it from the creator's panel", from: "user in the creator's panel" },
  { reason: "another thread's agent started the run", from: "another thread's agent" },
  { reason: "the user wrote into the run", userSteer: true },
  { reason: "the run was interrupted", status: "interrupted" },
  { reason: "the run was cancelled", status: "cancelled" },
  { reason: "the run waits on a request", status: "waiting" },
  { reason: "the creator was archived", creator: "thread.archive" },
  { reason: "the creator was deleted", creator: "thread.delete" },
] as ReadonlyArray<{
  readonly reason: string;
  readonly from?: Sender;
  readonly userSteer?: true;
  readonly status?: OrchestrationV2Run["status"];
  readonly creator?: "thread.archive" | "thread.delete";
}>)("tells the creator nothing when $reason", (row) =>
  Effect.gen(function* () {
    const { orchestrator, reactor, createThread, send, end, reports } = yield* harness;
    const childId = ThreadId.make("thread:report-quiet-child");
    yield* createThread(childId, "Quiet", {
      reportsToCreator: row.reason !== "the thread was not asked to report",
    });
    const run = yield* send(childId, "only", row.from ?? "creator");
    if (row.creator !== undefined) {
      yield* orchestrator.dispatch({
        type: row.creator,
        commandId: CommandId.make(`creator:${row.creator}`),
        threadId: creatorId,
      });
    }
    const ended = yield* end(run, row.status ?? "completed", {
      reply: "Done.",
      ...(row.userSteer === undefined ? {} : { userSteer: true }),
    });
    yield* reactor.handle(ended);
    assert.lengthOf(yield* reports, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("tells a busy creator of every report that waited in one run", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, reactor, createThread, send, end, reports } = yield* harness;
    const busy = yield* send(creatorId, "busy", "user");
    const childIds = ["a", "b", "c"].map((name) => ThreadId.make(`thread:report-${name}`));
    for (const childId of childIds) {
      yield* createThread(childId, `Child ${childId}`, { reportsToCreator: true });
      const run = yield* send(childId, "only", "creator");
      yield* reactor.handle(
        yield* end(run, childId === childIds[1] ? "failed" : "completed", { reply: "Done." }),
      );
    }
    assert.lengthOf(yield* reports, 3);

    yield* end(busy, "completed");
    yield* orchestrator.resumeQueuedRuns;
    const { runs } = yield* projections.getThreadRecords(creatorId, ["runs"]);
    const [told, ...absorbed] = yield* reports;
    assert.deepEqual(
      [told!, ...absorbed].map(
        (message) => runs.find((run) => run.userMessageId === message.id)?.status === "cancelled",
      ),
      [false, true, true],
    );
    assert.deepEqual(told!.notification, {
      source: { kind: "thread_report", threadIds: childIds },
      outcome: "failed",
      summary: childIds
        .map(
          (childId) =>
            `Thread "Child ${childId}" ${childId === childIds[1] ? "failed" : "finished"}`,
        )
        .join("; "),
    });
    for (const childId of childIds) assert.include(told!.text, `(threadId ${childId})`);
    assert.lengthOf(told!.text.split("It needs no acknowledgement."), 2);
  }).pipe(Effect.provide(layerTest)),
);
