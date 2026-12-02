import { assert, it } from "@effect/vitest";
import {
  BotHeldActionId,
  BotId,
  CommandId,
  EnvironmentId,
  EventId,
  type OrchestrationV2BotHeldAction,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  RunId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as BotActionGuardTag from "@t3tools/provider-core/server/BotActionGuard";
import type { BotAction } from "@t3tools/provider-core/server/botActionPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CoordinatorTerm from "../ledger/coordinatorTerm.ts";
import * as FleetClaims from "../ledger/FleetClaims.ts";
import * as FleetRedispatch from "../ledger/FleetRedispatch.ts";
import * as FleetTaskControl from "../ledger/FleetTaskControl.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotActionGuard from "./BotActionGuard.ts";
import * as BotHeldActionReactor from "./BotHeldActionReactor.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for the bot guard"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerBase = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-guard" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerTest = Layer.mergeAll(BotActionGuard.layer, BotHeldActionReactor.layer).pipe(
  Layer.provideMerge(layerBase),
);

const projectId = ProjectId.make("project:bot-guard");
const FORCE_PUSH: BotAction = { kind: "shell", command: "git push --force origin main" };
const RESET_HARD: BotAction = { kind: "shell", command: "git reset --hard HEAD~1" };
const RM_RF: BotAction = { kind: "shell", command: "rm -rf /tmp/build" };
const DELETE_PROJECT: BotAction = { kind: "t3-tool", name: "t3_project_delete" };

const startBot = Effect.fn("BotActionGuard.test.startBot")(function* (key: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${key}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${key}`),
    threadId,
    projectId,
    title: key,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "thread.commander.mark",
    commandId: CommandId.make(`mark-${key}`),
    threadId,
  });
  return { threadId, botId: BotId.make(`bot:mark-${key}`) };
});

const startPlainThread = Effect.fn("BotActionGuard.test.startPlainThread")(function* (key: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${key}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${key}`),
    threadId,
    projectId,
    title: key,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

/** A delegated child of `parentId`: its lineage points up, and nothing marks it as a bot. */
const startChildOf = Effect.fn("BotActionGuard.test.startChildOf")(function* (
  parentId: ThreadId,
  key: string,
  /** `root`: only the lineage root names the bot's thread; the parent link is gone. */
  shape: "parent" | "root" = "parent",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const parent = yield* projections.getThread(parentId);
  const threadId = ThreadId.make(`thread:${key}`);
  const now = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make(`event:${key}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      ...parent,
      id: threadId,
      title: key,
      lineage: {
        rootThreadId: parent.lineage.rootThreadId,
        parentThreadId: shape === "root" ? null : parentId,
        relationshipToParent: shape === "root" ? null : "subagent",
      },
    },
  });
  return threadId;
});

const heldRows = (botId: BotId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.listBotHeldActions({ botId }),
  );

const heldRowCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly total: number }>`
    SELECT COUNT(*) AS total FROM orchestration_v2_projection_bot_held_actions
  `;
  return rows[0]?.total;
});

const resolve = (
  threadId: ThreadId,
  heldActionId: BotHeldActionId,
  resolution: "approve" | "decline",
  commandId: string,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "bot.held-action.resolve",
      commandId: CommandId.make(commandId),
      threadId,
      heldActionId,
      resolution,
    }),
  );

const heldIdOf = (verdict: BotActionGuardTag.BotActionGuardVerdict): BotHeldActionId => {
  assert.equal(verdict.decision, "hold");
  return BotHeldActionId.make(verdict.decision === "hold" ? verdict.heldActionId : "");
};

it.effect("a thread counts as a bot's through its row, its rotation or its lineage", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { threadId: botThread, botId } = yield* startBot("owner");
    const child = yield* startChildOf(botThread, "owner-child");
    const grandchild = yield* startChildOf(child, "owner-grandchild");
    const plain = yield* startPlainThread("plain");
    const rootOnly = yield* startChildOf(botThread, "owner-root-only", "root");

    // The bot's own thread, a child, and a grandchild all act for the bot.
    const own = yield* guard.check({ threadId: botThread, action: FORCE_PUSH });
    const fromChild = yield* guard.check({ threadId: child, action: RESET_HARD });
    const fromGrandchild = yield* guard.check({ threadId: grandchild, action: DELETE_PROJECT });
    assert.equal(own.decision, "hold");
    assert.equal(fromChild.decision, "hold");
    assert.equal(fromGrandchild.decision, "hold");
    const fromRootOnly = yield* guard.check({
      threadId: rootOnly,
      action: { kind: "shell", command: "git branch -D old" },
    });
    assert.equal(fromRootOnly.decision, "hold");

    // After a rotation the old thread still acts for the bot through `rotatedTo`.
    const successor = ThreadId.make("thread:owner-next");
    yield* orchestrator.dispatch({
      type: "bot.rotate-session",
      commandId: CommandId.make("rotate-owner"),
      botId,
      threadId: botThread,
      targetThreadId: successor,
      reason: "manual",
    });
    const fromRotated = yield* guard.check({ threadId: botThread, action: RM_RF });
    const fromSuccessor = yield* guard.check({
      threadId: successor,
      action: { kind: "shell", command: "git clean -fdx" },
    });
    assert.equal(fromRotated.decision, "hold");
    assert.equal(fromSuccessor.decision, "hold");

    const rows = yield* heldRows(botId);
    assert.deepEqual(
      rows.map((row) => [row.threadId, row.category, row.status]),
      [
        [botThread, "delete", "pending"],
        [child, "delete", "pending"],
        [grandchild, "delete", "pending"],
        [rootOnly, "delete", "pending"],
        [botThread, "delete", "pending"],
        [successor, "delete", "pending"],
      ],
    );

    // Once the bot is retired, the thread it left no longer acts for it, and holds no record.
    yield* orchestrator.dispatch({
      type: "thread.commander.unmark",
      commandId: CommandId.make("unmark-owner"),
      threadId: successor,
    });
    const rowsBeforeRetire = (yield* heldRows(botId)).length;
    const fromRetired = yield* guard.check({
      threadId: botThread,
      action: { kind: "shell", command: "terraform destroy" },
    });
    assert.deepEqual(fromRetired, { decision: "allow" });
    assert.lengthOf(yield* heldRows(botId), rowsBeforeRetire);

    // A thread that is no bot's passes, and nothing is recorded for it.
    const before = yield* heldRowCount;
    const fromPlain = yield* guard.check({ threadId: plain, action: FORCE_PUSH });
    assert.deepEqual(fromPlain, { decision: "allow" });
    assert.equal(yield* heldRowCount, before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ownership names a bot's own thread and its descendants, and no other thread", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId: botThread } = yield* startBot("ownership");
    const child = yield* startChildOf(botThread, "ownership-child");
    const grandchild = yield* startChildOf(child, "ownership-grandchild");
    const plain = yield* startPlainThread("ownership-plain");
    assert.deepEqual(yield* guard.ownership(botThread), { kind: "bot" });
    assert.deepEqual(yield* guard.ownership(child), { kind: "bot" });
    assert.deepEqual(yield* guard.ownership(grandchild), { kind: "bot" });
    assert.deepEqual(yield* guard.ownership(plain), { kind: "plain" });
    // A thread the guard cannot read is an error, never "plain".
    const unreadable = yield* Effect.flip(
      guard.ownership(ThreadId.make("thread:ownership-unknown")),
    );
    assert.isTrue(BotActionGuardTag.isBotActionGuardError(unreadable));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a bot thread's ordinary commands pass without a record", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId } = yield* startBot("ordinary");
    const verdict = yield* guard.check({
      threadId,
      action: { kind: "shell", command: "git push -u origin feature" },
    });
    assert.deepEqual(verdict, { decision: "allow" });
    assert.equal(yield* heldRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the same action held twice keeps one pending record and one id", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId, botId } = yield* startBot("dedupe");
    const child = yield* startChildOf(threadId, "dedupe-child");
    const [first, fromChild] = yield* Effect.all(
      [
        guard.check({ threadId, action: FORCE_PUSH }),
        guard.check({ threadId: child, action: FORCE_PUSH }),
      ],
      { concurrency: 2 },
    );
    const again = yield* guard.check({ threadId, action: FORCE_PUSH });
    const sql = yield* SqlClient.SqlClient;
    const events = yield* sql<{ total: number }>`
      SELECT COUNT(*) AS total FROM orchestration_events WHERE event_type = 'bot.action-held'
    `;
    assert.equal(events[0]?.total, 1);
    const other = yield* guard.check({ threadId, action: RESET_HARD });
    assert.equal(heldIdOf(again), heldIdOf(first));
    assert.equal(heldIdOf(fromChild), heldIdOf(first));
    assert.notEqual(heldIdOf(other), heldIdOf(first));
    const rows = yield* heldRows(botId);
    assert.deepEqual(
      rows.map((row) => row.status),
      ["pending", "pending"],
    );
    // The refusal names the id and tells the model not to retry or reshape the action.
    assert.include(first.decision === "hold" ? first.message : "", heldIdOf(first));
    for (const phrase of [
      "Do not retry",
      "do not split it up or rewrite it as a script",
      "open items",
      "continue with other work",
    ]) {
      assert.include(first.decision === "hold" ? first.message : "", phrase);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an approval is one permit: of two racing callers one passes, and it lapses in a day",
  () =>
    Effect.gen(function* () {
      const guard = yield* BotActionGuardTag.BotActionGuard;
      const { threadId, botId } = yield* startBot("permit");
      const held = yield* guard.check({ threadId, action: FORCE_PUSH });
      const heldId = heldIdOf(held);
      yield* resolve(threadId, heldId, "approve", "approve-permit");

      const raced = yield* Effect.all(
        [
          guard.check({ threadId, action: FORCE_PUSH }),
          guard.check({ threadId, action: FORCE_PUSH }),
        ],
        { concurrency: 2 },
      );
      assert.deepEqual(raced.map((verdict) => verdict.decision).toSorted(), ["allow", "hold"]);
      const afterRace = yield* heldRows(botId);
      assert.deepEqual(
        afterRace.map((row) => row.status),
        ["consumed", "pending"],
      );

      // Another approval, left unused past 24 hours, no longer lets the action through.
      const newest = afterRace[1]!;
      yield* resolve(threadId, newest.id, "approve", "approve-permit-late");
      yield* TestClock.adjust("24 hours");
      const late = yield* guard.check({ threadId, action: FORCE_PUSH });
      assert.equal(late.decision, "hold");
      const afterLapse = yield* heldRows(botId);
      assert.deepEqual(
        afterLapse.map((row) => row.status),
        ["consumed", "expired", "pending"],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a permit runs a day from the approval and matches the command as written", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId, botId } = yield* startBot("window");
    const held = yield* guard.check({ threadId, action: RESET_HARD });
    // The maintainer answers long after the bot asked; the day counts from the answer.
    yield* TestClock.adjust("30 hours");
    yield* resolve(threadId, heldIdOf(held), "approve", "approve-window");
    yield* TestClock.adjust("1 hour");
    const padded = yield* guard.check({
      threadId,
      action: { kind: "shell", command: `  ${RESET_HARD.command}  ` },
    });
    assert.deepEqual(padded, { decision: "allow" });
    assert.deepEqual(
      (yield* heldRows(botId)).map((row) => row.status),
      ["consumed"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("approving the delete of one project allows no other", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId, botId } = yield* startBot("targets");
    const first = yield* guard.check({ threadId, action: DELETE_PROJECT, target: "project:a" });
    assert.include(first.decision === "hold" ? first.message : "", "project:a");
    yield* resolve(threadId, heldIdOf(first), "approve", "approve-target");
    const other = yield* guard.check({ threadId, action: DELETE_PROJECT, target: "project:b" });
    assert.equal(other.decision, "hold");
    assert.include(other.decision === "hold" ? other.message : "", "project:b");
    const same = yield* guard.check({ threadId, action: DELETE_PROJECT, target: "project:a" });
    assert.deepEqual(same, { decision: "allow" });
    assert.deepEqual(
      (yield* heldRows(botId)).map((row) => row.status),
      ["consumed", "pending"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a record keeps what the bot tried as fields, for clients that word it themselves", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId, botId } = yield* startBot("fields");
    yield* guard.check({ threadId, action: FORCE_PUSH });
    yield* guard.check({ threadId, action: DELETE_PROJECT, target: "project:a" });
    yield* guard.check({
      threadId,
      action: { kind: "mcp", server: "stripe", tool: "create_charge_payment" },
    });
    assert.deepEqual(
      (yield* heldRows(botId)).map((row) => row.action),
      [
        { kind: "shell", command: "git push --force origin main" },
        { kind: "t3-tool", name: "t3_project_delete", target: "project:a" },
        { kind: "mcp", server: "stripe", tool: "create_charge_payment" },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("two permit spends racing on one approval commit exactly one consumed event", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { threadId, botId } = yield* startBot("spend");
    const heldId = heldIdOf(yield* guard.check({ threadId, action: RESET_HARD }));
    yield* resolve(threadId, heldId, "approve", "approve-spend");
    const spend = (commandId: string) =>
      orchestrator.dispatch({
        type: "bot.held-action.consume",
        commandId: CommandId.make(commandId),
        threadId,
        heldActionId: heldId,
      });
    const results = yield* Effect.all([spend("spend-a"), spend("spend-b")], { concurrency: 2 });
    const consumed = results
      .flatMap((result) => result.storedEvents)
      .filter(
        ({ event }) => event.type === "bot.action-held" && event.payload.status === "consumed",
      );
    assert.lengthOf(consumed, 1);
    assert.deepEqual(
      (yield* heldRows(botId)).map((row) => row.status),
      ["consumed"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "approving and declining tell the bot's current thread, not the thread it was held on",
  () =>
    Effect.gen(function* () {
      const guard = yield* BotActionGuardTag.BotActionGuard;
      const reactor = yield* BotHeldActionReactor.BotHeldActionReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId: first, botId } = yield* startBot("answer");
      // Held from a child task, so the answer has to find the bot rather than the origin.
      const child = yield* startChildOf(first, "answer-child");
      const approvedHold = yield* guard.check({ threadId: child, action: FORCE_PUSH });
      const declinedHold = yield* guard.check({ threadId: child, action: RESET_HARD });
      const second = ThreadId.make("thread:answer-next");
      yield* orchestrator.dispatch({
        type: "bot.rotate-session",
        commandId: CommandId.make("rotate-answer"),
        botId,
        threadId: first,
        targetThreadId: second,
        reason: "manual",
      });

      // An answer sent from a thread the action was not held on is refused and changes nothing.
      const elsewhere = yield* startPlainThread("answer-elsewhere");
      const misdirected = yield* resolve(
        elsewhere,
        heldIdOf(approvedHold),
        "approve",
        "approve-misdirected",
      ).pipe(Effect.flip);
      assert.equal(misdirected._tag, "OrchestratorDispatchError");
      assert.deepEqual(
        (yield* heldRows(botId)).map((row) => row.status),
        ["pending", "pending"],
      );

      // The bot is mid-turn: the answer has to wait its turn rather than steer or restart it.
      const busyRun = RunId.make("run:answer-busy");
      const busyAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:answer-busy"),
        type: "run.created",
        threadId: second,
        runId: busyRun,
        occurredAt: busyAt,
        payload: {
          id: busyRun,
          threadId: second,
          ordinal: 50,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:answer-busy"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: busyAt,
          startedAt: busyAt,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const approved = yield* resolve(child, heldIdOf(approvedHold), "approve", "approve-answer");
      const declined = yield* resolve(child, heldIdOf(declinedHold), "decline", "decline-answer");
      for (const stored of [...approved.storedEvents, ...declined.storedEvents]) {
        yield* reactor.handle(stored.event);
      }

      const records = yield* projections.getThreadRecords(second, ["messages", "runs"]);
      const messages = records.messages;
      const approvedMessage = messages.find((message) => message.id.endsWith(":approved"));
      assert.equal(
        records.runs.find((run) => run.userMessageId === approvedMessage?.id)?.status,
        "queued",
      );
      const answers = messages.filter((message) =>
        message.id.startsWith("message:bot-held-action:"),
      );
      assert.lengthOf(answers, 2);
      const textOf = (status: "approved" | "declined") =>
        answers.find((message) => message.id.endsWith(`:${status}`))?.text ?? "";
      assert.match(textOf("approved"), /may redo it/);
      assert.match(textOf("approved"), /24 hours/);
      assert.match(textOf("declined"), /another approach/);
      for (const origin of [child, first]) {
        const elsewhere = (yield* projections.getThreadRecords(origin, ["messages"])).messages;
        assert.lengthOf(
          elsewhere.filter((message) => message.id.startsWith("message:bot-held-action:")),
          0,
        );
      }

      // Answering twice changes nothing: a repeat approve is a no-op and a late decline is refused.
      const repeat = yield* resolve(
        child,
        heldIdOf(approvedHold),
        "approve",
        "approve-answer-again",
      );
      assert.lengthOf(repeat.storedEvents, 0);
      const flipped = yield* resolve(
        child,
        heldIdOf(approvedHold),
        "decline",
        "decline-answer-late",
      ).pipe(Effect.flip);
      assert.equal(flipped._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("the answer is a queued message on the bot's current thread, nothing else", () =>
  Effect.gen(function* () {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const now = yield* DateTime.now;
    const bot = {
      id: BotId.make("bot:mock"),
      name: "Mock",
      status: "active" as const,
      currentThreadId: ThreadId.make("thread:mock-current"),
      createdAt: now,
      updatedAt: now,
    };
    const held: OrchestrationV2BotHeldAction = {
      id: BotHeldActionId.make("bot-held:mock"),
      botId: bot.id,
      threadId: ThreadId.make("thread:mock-origin"),
      category: "delete",
      ruleId: "rule",
      summary: "Force push",
      fingerprint: "print",
      status: "approved",
      createdAt: now,
      resolvedAt: now,
      consumedAt: null,
      expiredAt: null,
      updatedAt: now,
    };
    const eventFor = (record: OrchestrationV2BotHeldAction): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:mock:${record.status}`),
      type: "bot.action-held",
      threadId: record.threadId,
      occurredAt: now,
      payload: record,
    });
    const reactor = yield* BotHeldActionReactor.BotHeldActionReactor.pipe(
      Effect.provide(
        BotHeldActionReactor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                dispatch: (command) =>
                  Effect.sync(() => {
                    dispatched.push(command);
                    return { sequence: 1, storedEvents: [] };
                  }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getBot: () => Effect.succeed(bot),
              }),
            ),
          ),
        ),
      ),
    );
    yield* reactor.handle(eventFor(held));
    // Only an answer is a message: a new hold, a spent permit and a lapse tell the bot nothing.
    for (const status of ["pending", "consumed", "expired"] as const) {
      yield* reactor.handle(eventFor({ ...held, status }));
    }
    assert.lengthOf(dispatched, 1);
    const [command] = dispatched;
    assert.equal(command?.type, "message.dispatch");
    if (command?.type !== "message.dispatch") return;
    assert.equal(command.threadId, bot.currentThreadId);
    assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
    assert.equal(command.createdBy, "agent");
    assert.equal(command.creationSource, "server");
  }),
);

it.effect("a retired bot is told nothing and records nothing more", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const reactor = yield* BotHeldActionReactor.BotHeldActionReactor;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, botId } = yield* startBot("gone");
    const held = yield* guard.check({ threadId, action: FORCE_PUSH });
    yield* orchestrator.dispatch({
      type: "thread.commander.unmark",
      commandId: CommandId.make("unmark-gone"),
      threadId,
    });
    const approved = yield* resolve(threadId, heldIdOf(held), "approve", "approve-gone");
    for (const stored of approved.storedEvents) yield* reactor.handle(stored.event);
    const messages = (yield* projections.getThreadRecords(threadId, ["messages"])).messages;
    assert.lengthOf(
      messages.filter((message) => message.id.startsWith("message:bot-held-action:")),
      0,
    );

    const refused = yield* orchestrator
      .dispatch({
        type: "bot.held-action.record",
        commandId: CommandId.make("record-gone"),
        threadId,
        heldActionId: BotHeldActionId.make("bot-held:gone"),
        botId,
        category: "delete",
        ruleId: "rule",
        summary: "summary",
        fingerprint: "print",
      })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorDispatchError");
    assert.lengthOf(yield* heldRows(botId), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a pending held action never stops a rotation or shows up as a runtime request", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, botId } = yield* startBot("quiet");
    const held = yield* guard.check({ threadId, action: FORCE_PUSH });
    assert.equal(held.decision, "hold");

    // Everything rotation and idle compaction read about the thread stays empty of it.
    const records = yield* projections.getThreadRecords(threadId, [
      "runtimeRequests",
      "runs",
      "messages",
      "contextTransfers",
    ]);
    assert.deepEqual(records.runtimeRequests, []);
    const next = ThreadId.make("thread:quiet-next");
    const rotated = yield* orchestrator.dispatch({
      type: "bot.rotate-session",
      commandId: CommandId.make("rotate-quiet"),
      botId,
      threadId,
      targetThreadId: next,
      reason: "manual",
    });
    assert.isUndefined(rotated.replayed);
    assert.equal((yield* projections.getBot(botId))?.currentThreadId, next);
    // The record outlives the rotation: its owner is the bot.
    assert.deepEqual(
      (yield* heldRows(botId)).map((row) => row.status),
      ["pending"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "the pending held actions ride the shell of the bot's current thread until answered",
  () =>
    Effect.gen(function* () {
      const guard = yield* BotActionGuardTag.BotActionGuard;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, botId } = yield* startBot("shell");
      const plain = yield* startPlainThread("shell-plain");
      const shellOf = (id: ThreadId) => orchestrator.getThreadShell(id);
      assert.isUndefined((yield* shellOf(threadId))?.heldActions);

      const forcePush = heldIdOf(yield* guard.check({ threadId, action: FORCE_PUSH }));
      const resetHard = heldIdOf(yield* guard.check({ threadId, action: RESET_HARD }));
      assert.deepEqual(
        (yield* shellOf(threadId))?.heldActions?.map((held) => held.id),
        [forcePush, resetHard],
      );
      assert.isUndefined((yield* shellOf(plain))?.heldActions);

      // The record belongs to the bot: after a rotation the card is on the new thread, from the old one's id.
      const next = ThreadId.make("thread:shell-next");
      yield* orchestrator.dispatch({
        type: "bot.rotate-session",
        commandId: CommandId.make("rotate-shell"),
        botId,
        threadId,
        targetThreadId: next,
        reason: "manual",
      });
      assert.isUndefined((yield* shellOf(threadId))?.heldActions);
      const moved = (yield* shellOf(next))?.heldActions ?? [];
      assert.deepEqual(
        moved.map((held) => [held.id, held.threadId]),
        [
          [forcePush, threadId],
          [resetHard, threadId],
        ],
      );

      // Declining or approving takes a card off the shell; the answer lands on the bot, not the old thread.
      yield* resolve(threadId, forcePush, "decline", "decline-shell");
      yield* resolve(threadId, resetHard, "approve", "approve-shell");
      assert.isUndefined((yield* shellOf(next))?.heldActions);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a held action does not move the thread's own activity time", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = yield* startBot("activity");
    const before = (yield* projections.getThread(threadId)).updatedAt;
    yield* TestClock.adjust("1 minute");
    yield* guard.check({ threadId, action: FORCE_PUSH });
    const after = (yield* projections.getThread(threadId)).updatedAt;
    assert.equal(DateTime.toEpochMillis(after), DateTime.toEpochMillis(before));
  }).pipe(Effect.provide(layerTest)),
);

const DeleteToolkit = Toolkit.make(
  Tool.make("t3_project_delete", {
    parameters: Schema.Struct({ projectId: Schema.String }),
    success: Schema.Struct({ ran: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const DeleteOutcome = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    ran: Schema.optional(Schema.String),
  }),
);

const callDelete = (threadId: ThreadId, project: string) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      server.callTool({ name: "t3_project_delete", arguments: { projectId: project } }),
    ),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(DeleteOutcome)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, threadCaller(threadId)),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

/** Runs `body` against an in-process MCP server whose only tool is a counting `t3_project_delete`. */
const withDeleteTool = <A, E, R>(
  guardLayer: Layer.Layer<BotActionGuardTag.BotActionGuard>,
  body: (deleted: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const deleted: Array<string> = [];
    const handlers = McpToolAccess.toLayer(DeleteToolkit, {
      t3_project_delete: McpToolAccess.reads((input) =>
        Effect.sync(() => {
          deleted.push(input.projectId);
          return { ran: "deleted" };
        }),
      ),
    });
    return yield* body(deleted).pipe(
      Effect.provide(
        McpHttpServer.toolkitRegistration(DeleteToolkit, handlers).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(guardLayer),
        ),
      ),
    );
  });

it.effect("a bot calling t3_project_delete is held, the project stays, a record waits", () =>
  Effect.gen(function* () {
    const { threadId: botThread, botId } = yield* startBot("mcp-bot");
    const plainThread = yield* startPlainThread("mcp-plain");
    const guard = yield* BotActionGuardTag.BotActionGuard;
    yield* withDeleteTool(Layer.succeed(BotActionGuardTag.BotActionGuard, guard), (deleted) =>
      Effect.gen(function* () {
        const held = yield* callDelete(botThread, "project:a");
        assert.equal(held.code, "capability_denied");
        assert.include(held.message ?? "", "held");
        assert.include(held.message ?? "", "project:a");
        assert.deepEqual(deleted, []);
        const rows = yield* heldRows(botId);
        assert.deepEqual(
          rows.map((row) => [row.ruleId, row.category, row.status]),
          [["t3-project-delete", "delete", "pending"]],
        );
        // The same tool from a thread no bot owns runs as before.
        assert.equal((yield* callDelete(plainThread, "project:a")).ran, "deleted");
        assert.deepEqual(deleted, ["project:a"]);
        assert.lengthOf(yield* heldRows(botId), 1);

        // The maintainer approves deleting A; deleting B is held again and A goes through once.
        yield* resolve(botThread, rows[0]!.id, "approve", "approve-mcp-a");
        const other = yield* callDelete(botThread, "project:b");
        assert.equal(other.code, "capability_denied");
        assert.deepEqual(deleted, ["project:a"]);
        assert.equal((yield* callDelete(botThread, "project:a")).ran, "deleted");
        assert.deepEqual(deleted, ["project:a", "project:a"]);
        assert.equal((yield* callDelete(botThread, "project:a")).code, "capability_denied");
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

/** The real fleet task toolkit on its own ledger, behind `guardLayer`. */
const withFleetTaskTool = <A, E, R>(
  guardLayer: Layer.Layer<BotActionGuardTag.BotActionGuard>,
  body: Effect.Effect<A, E, R>,
) =>
  body.pipe(
    Effect.provide(
      McpHttpServer.layerFleetTasksToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(guardLayer),
        Layer.provideMerge(FleetTaskControl.layerForTest()),
        Layer.provide(
          Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true }),
        ),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("coordinator")),
          }),
        ),
      ),
    ),
  );

const seedFleetRoot = Effect.gen(function* () {
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const claims = yield* FleetClaims.FleetClaims;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
  yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
  yield* claims.claim(
    { sessionId: "machine-a", environmentId: "machine-a" },
    { repo: "example/one", issue: 7, taskId: "root", idempotencyKey: "claim-root" },
  );
  yield* claims.heartbeat("machine-b", {
    sequence: 1,
    leases: [],
    accepts: { repos: ["example/one"] },
  });
});

const fleetSpecCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly total: number;
  }>`SELECT COUNT(*) AS total FROM fleet_task_specs`;
  return rows[0]?.total;
});

const fleetTaskInput = {
  repo: "example/one",
  issue: 7,
  taskId: "child-a",
  parentTaskId: "root",
  title: "Child A",
  message: "do the thing",
};

const FleetCreateOutcome = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    outcome: Schema.optional(Schema.String),
  }),
);

const callFleetCreate = (threadId: ThreadId, args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "fleet_task_create", arguments: args })),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(FleetCreateOutcome)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, threadCaller(threadId)),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.effect(
  "a bot thread or its child calling fleet_task_create is held until the same call is approved",
  () =>
    Effect.gen(function* () {
      const { threadId: botThread, botId } = yield* startBot("fleet-bot");
      const child = yield* startChildOf(botThread, "fleet-bot-child");
      const guard = yield* BotActionGuardTag.BotActionGuard;
      yield* withFleetTaskTool(
        Layer.succeed(BotActionGuardTag.BotActionGuard, guard),
        Effect.gen(function* () {
          yield* seedFleetRoot;
          const fromBot = yield* callFleetCreate(botThread, fleetTaskInput);
          assert.equal(fromBot.code, "capability_denied");
          assert.equal(yield* fleetSpecCount, 0);
          const fromChild = yield* callFleetCreate(child, fleetTaskInput);
          assert.equal(fromChild.code, "capability_denied");
          assert.equal(yield* fleetSpecCount, 0);
          const rows = yield* heldRows(botId);
          assert.deepEqual(
            rows.map((row) => [row.ruleId, row.category, row.status]),
            [["t3-fleet-task-create", "spend", "pending"]],
          );

          // The permit is for these arguments: a changed message is held again.
          yield* resolve(botThread, rows[0]!.id, "approve", "approve-fleet-create");
          const changed = yield* callFleetCreate(botThread, {
            ...fleetTaskInput,
            message: "do the thing!",
          });
          assert.equal(changed.code, "capability_denied");
          assert.equal(yield* fleetSpecCount, 0);

          const approved = yield* callFleetCreate(botThread, fleetTaskInput);
          assert.equal(approved.outcome, "created");
          assert.equal(yield* fleetSpecCount, 1);
          assert.deepEqual(
            (yield* heldRows(botId)).map((row) => row.status),
            ["consumed", "pending"],
          );
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread no bot owns creates fleet tasks as before and leaves no record", () =>
  Effect.gen(function* () {
    const plainThread = yield* startPlainThread("fleet-plain");
    const guard = yield* BotActionGuardTag.BotActionGuard;
    yield* withFleetTaskTool(
      Layer.succeed(BotActionGuardTag.BotActionGuard, guard),
      Effect.gen(function* () {
        yield* seedFleetRoot;
        const created = yield* callFleetCreate(plainThread, fleetTaskInput);
        assert.equal(created.outcome, "created");
        assert.equal(yield* fleetSpecCount, 1);
      }),
    );
    const rows = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{
          readonly total: number;
        }>`SELECT COUNT(*) AS total FROM orchestration_v2_projection_bot_held_actions`,
    );
    assert.equal(rows[0]?.total, 0);
  }).pipe(Effect.provide(layerTest)),
);

/** The real input of `delegate_task` behind the real guard; its handler only counts what reaches it. */
const DelegateToolkit = Toolkit.make(
  Tool.make("delegate_task", {
    parameters: OrchestratorMcpDelegateTaskInput,
    success: Schema.Struct({ ran: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const withDelegateTool = <A, E, R>(
  guardLayer: Layer.Layer<BotActionGuardTag.BotActionGuard>,
  body: (delegated: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const delegated: Array<string> = [];
    const handlers = McpToolAccess.toLayer(DelegateToolkit, {
      delegate_task: McpToolAccess.reads((input) =>
        Effect.sync(() => {
          delegated.push(input.task);
          return { ran: "delegated" };
        }),
      ),
    });
    return yield* body(delegated).pipe(
      Effect.provide(
        McpHttpServer.toolkitRegistration(DelegateToolkit, handlers).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(guardLayer),
        ),
      ),
    );
  });

const otherEnvironment = EnvironmentId.make("environment-other");
const thisEnvironment = EnvironmentId.make("environment");

const callDelegate = (threadId: ThreadId, args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "delegate_task", arguments: args })),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(DeleteOutcome)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, threadCaller(threadId)),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const delegateTo = (environmentId: EnvironmentId | undefined, task = "run the suite") => ({
  task,
  ...(environmentId === undefined ? {} : { target: { environmentId } }),
});

it.effect(
  "a bot delegating to another environment is held until the same target and brief are approved",
  () =>
    Effect.gen(function* () {
      const { threadId: botThread, botId } = yield* startBot("delegate-bot");
      const child = yield* startChildOf(botThread, "delegate-bot-child");
      const guard = yield* BotActionGuardTag.BotActionGuard;
      yield* withDelegateTool(Layer.succeed(BotActionGuardTag.BotActionGuard, guard), (delegated) =>
        Effect.gen(function* () {
          const fromBot = yield* callDelegate(botThread, delegateTo(otherEnvironment));
          assert.equal(fromBot.code, "capability_denied");
          const fromChild = yield* callDelegate(child, delegateTo(otherEnvironment));
          assert.equal(fromChild.code, "capability_denied");
          assert.deepEqual(delegated, []);
          const rows = yield* heldRows(botId);
          assert.deepEqual(
            rows.map((row) => [row.ruleId, row.category, row.status]),
            [["t3-delegate-remote", "spend", "pending"]],
          );
          // The record keeps what the maintainer is asked about: the tool, where, and the brief.
          const action = rows[0]!.action;
          assert.deepEqual(action === undefined ? null : Object.keys(action).toSorted(), [
            "kind",
            "name",
            "target",
          ]);
          assert.deepEqual(
            JSON.parse(action?.kind === "t3-tool" ? (action.target ?? "null") : "null"),
            { task: "run the suite", target: { environmentId: otherEnvironment } },
          );

          yield* resolve(botThread, rows[0]!.id, "approve", "approve-delegate");
          // The permit is for this target and this brief: another of either is held again.
          const elsewhere = yield* callDelegate(
            botThread,
            delegateTo(EnvironmentId.make("environment-third")),
          );
          assert.equal(elsewhere.code, "capability_denied");
          const reworded = yield* callDelegate(
            botThread,
            delegateTo(otherEnvironment, "run the suite!"),
          );
          assert.equal(reworded.code, "capability_denied");
          assert.deepEqual(delegated, []);

          const approved = yield* callDelegate(botThread, delegateTo(otherEnvironment));
          assert.equal(approved.ran, "delegated");
          assert.deepEqual(delegated, ["run the suite"]);
          assert.equal(
            (yield* callDelegate(botThread, delegateTo(otherEnvironment))).code,
            "capability_denied",
          );
          const statuses = (yield* heldRows(botId)).map((row) => row.status);
          assert.equal(statuses.filter((status) => status === "consumed").length, 1);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a bot delegating to this environment passes without a record", () =>
  Effect.gen(function* () {
    const { threadId: botThread, botId } = yield* startBot("delegate-local");
    const guard = yield* BotActionGuardTag.BotActionGuard;
    yield* withDelegateTool(Layer.succeed(BotActionGuardTag.BotActionGuard, guard), (delegated) =>
      Effect.gen(function* () {
        // No target, and a target that names this environment, both stay here.
        assert.equal((yield* callDelegate(botThread, delegateTo(undefined))).ran, "delegated");
        assert.equal(
          (yield* callDelegate(botThread, delegateTo(thisEnvironment, "again"))).ran,
          "delegated",
        );
        assert.deepEqual(delegated, ["run the suite", "again"]);
        assert.lengthOf(yield* heldRows(botId), 0);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread no bot owns delegates to another environment as before, with no record", () =>
  Effect.gen(function* () {
    const plainThread = yield* startPlainThread("delegate-plain");
    const guard = yield* BotActionGuardTag.BotActionGuard;
    yield* withDelegateTool(Layer.succeed(BotActionGuardTag.BotActionGuard, guard), (delegated) =>
      Effect.gen(function* () {
        const outcome = yield* callDelegate(plainThread, delegateTo(otherEnvironment));
        assert.equal(outcome.ran, "delegated");
        assert.deepEqual(delegated, ["run the suite"]);
      }),
    );
    assert.equal(yield* heldRowCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a task a bot delegates here is a child the guard already follows to the bot", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const { threadId: botThread, botId } = yield* startBot("delegate-lineage");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-delegate-lineage"),
      threadId: botThread,
      messageId: MessageId.make("message:delegate-lineage"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(botThread)).runs[0]!;
    // The command `delegate_task` dispatches for a task that stays in this environment.
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-lineage-child"),
      parentThreadId: botThread,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childThreadId = (yield* projections.getThreadProjection(botThread)).subagents[0]!
      .childThreadId!;
    const child = yield* projections.getThread(childThreadId);
    assert.equal(child.lineage.parentThreadId, botThread);
    const fromChild = yield* guard.check({ threadId: childThreadId, action: DELETE_PROJECT });
    assert.equal(fromChild.decision, "hold");
    assert.lengthOf(yield* heldRows(botId), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a guard that cannot answer stops a bot's t3_project_delete", () =>
  Effect.gen(function* () {
    const { threadId } = yield* startBot("mcp-broken");
    const broken = Layer.succeed(BotActionGuardTag.BotActionGuard, {
      check: () =>
        Effect.fail(
          new BotActionGuardTag.BotActionGuardError({ threadId, cause: "projection unreadable" }),
        ),
      ownership: () => Effect.succeed({ kind: "bot" }),
    });
    yield* withDeleteTool(broken, (deleted) =>
      Effect.gen(function* () {
        const outcome = yield* callDelete(threadId, "project:a");
        assert.equal(outcome.code, "orchestration_error");
        assert.deepEqual(deleted, []);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a toolkit with a held tool does not build without a guard", () =>
  Effect.gen(function* () {
    const handlers = McpToolAccess.toLayer(DeleteToolkit, {
      t3_project_delete: McpToolAccess.reads(() => Effect.succeed({ ran: "deleted" })),
    });
    const exit = yield* McpHttpServer.toolkitRegistration(DeleteToolkit, handlers).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.build,
      Effect.scoped,
      Effect.exit,
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), "no BotActionGuard was provided");
  }),
);

it.effect("an agent cannot reach the held-action answer through any MCP tool", () =>
  Effect.gen(function* () {
    const scan = yield* Effect.promise(async () => {
      const { readdir, readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const root = join(import.meta.dirname, "..", "mcp");
      const offenders: Array<string> = [];
      const walk = async (directory: string): Promise<void> => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) {
            await walk(path);
          } else if (/\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name)) {
            if (/bot\.held-action|heldAction/u.test(await readFile(path, "utf8"))) {
              offenders.push(path);
            }
          }
        }
      };
      await walk(root);
      return offenders;
    });
    assert.deepEqual(scan, []);
  }),
);

// Counts the statements the guard's own projection store sends; the harness keeps its own.
const statementCount = { value: 0 };
const countingSql = (sql: SqlClient.SqlClient): SqlClient.SqlClient =>
  new Proxy(sql, {
    apply: (target, thisArg, args) => {
      statementCount.value += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });
const layerCountingGuard = BotActionGuard.layer.pipe(
  Layer.provide(
    Layer.fresh(ProjectionStore.layer).pipe(
      Layer.provide(
        Layer.effect(
          SqlClient.SqlClient,
          Effect.map(Effect.service(SqlClient.SqlClient), countingSql),
        ).pipe(Layer.provide(layerDatabase)),
      ),
    ),
  ),
  Layer.provideMerge(layerBase),
);

const interfereAfterRead = { value: Effect.void as Effect.Effect<void> };
const runInterference = () => {
  const once = interfereAfterRead.value;
  interfereAfterRead.value = Effect.void;
  return once;
};
const layerRacingStore = Layer.effect(
  ProjectionStore.ProjectionStoreV2,
  Effect.map(Effect.service(ProjectionStore.ProjectionStoreV2), (store) => ({
    ...store,
    hasLiveBots: store.hasLiveBots.pipe(Effect.tap(() => runInterference())),
    getLiveBotByThread: (threadId: ThreadId) =>
      store.getLiveBotByThread(threadId).pipe(Effect.tap(() => runInterference())),
  })),
).pipe(Layer.provide(Layer.fresh(ProjectionStore.layer).pipe(Layer.provide(layerDatabase))));
const layerRacingGuard = BotActionGuard.layer.pipe(
  Layer.provide(layerRacingStore),
  Layer.provideMerge(layerBase),
);

const CHECKS = 25;

it.effect("a thread that is no bot's costs a fixed number of reads, however many calls", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const plain = yield* startPlainThread("perf-plain");

    // No bot exists: one answer for the whole process, then none.
    statementCount.value = 0;
    for (let call = 0; call < CHECKS; call += 1) {
      assert.deepEqual(yield* guard.check({ threadId: plain, action: FORCE_PUSH }), {
        decision: "allow",
      });
    }
    assert.isAtMost(statementCount.value, 1);

    // A bot elsewhere: the first call works out that this thread is nobody's, the rest reuse it.
    yield* startBot("perf-owner");
    const second = yield* startPlainThread("perf-second");
    statementCount.value = 0;
    for (let call = 0; call < CHECKS; call += 1) {
      yield* guard.check({ threadId: second, action: FORCE_PUSH });
    }
    assert.isAtMost(statementCount.value, 3);

    // A child's walk to its bot leaves the threads on the way answered too.
    const { threadId: botThread } = yield* startBot("perf-lineage");
    const child = yield* startChildOf(botThread, "perf-lineage-child");
    const grandchild = yield* startChildOf(child, "perf-lineage-grandchild");
    assert.equal(
      (yield* guard.check({ threadId: grandchild, action: FORCE_PUSH })).decision,
      "hold",
    );
    statementCount.value = 0;
    // An ordinary command is allowed once the bot is known, so only the lookup is counted.
    yield* guard.check({ threadId: child, action: { kind: "shell", command: "ls" } });
    assert.equal(statementCount.value, 0);
  }).pipe(Effect.provide(layerCountingGuard)),
);

it.effect("a thread cached as no bot's is judged a bot's as soon as a bot takes it", () =>
  Effect.gen(function* () {
    const guard = yield* BotActionGuardTag.BotActionGuard;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const marked = yield* startPlainThread("fresh-marked");
    const moved = yield* startPlainThread("fresh-moved");
    const child = yield* startPlainThread("fresh-child");

    // No bot yet: all three are cached as nobody's.
    for (const threadId of [marked, moved, child]) {
      assert.deepEqual(yield* guard.check({ threadId, action: FORCE_PUSH }), { decision: "allow" });
    }

    // A new bot on one of them, then a bot that moves onto another, take effect at once.
    yield* orchestrator.dispatch({
      type: "thread.commander.mark",
      commandId: CommandId.make("mark-fresh-marked"),
      threadId: marked,
    });
    assert.equal((yield* guard.check({ threadId: marked, action: FORCE_PUSH })).decision, "hold");
    assert.deepEqual(yield* guard.check({ threadId: moved, action: FORCE_PUSH }), {
      decision: "allow",
    });
    yield* orchestrator.dispatch({
      type: "bot.switch-thread",
      commandId: CommandId.make("fresh-switch"),
      botId: BotId.make("bot:mark-fresh-marked"),
      threadId: marked,
      targetThreadId: moved,
    });
    assert.equal((yield* guard.check({ threadId: moved, action: FORCE_PUSH })).decision, "hold");

    // And a retired bot stops holding what it held while cached.
    yield* orchestrator.dispatch({
      type: "thread.commander.unmark",
      commandId: CommandId.make("fresh-unmark"),
      threadId: moved,
    });
    assert.deepEqual(yield* guard.check({ threadId: moved, action: FORCE_PUSH }), {
      decision: "allow",
    });
    assert.deepEqual(yield* guard.check({ threadId: child, action: FORCE_PUSH }), {
      decision: "allow",
    });
  }).pipe(Effect.provide(layerCountingGuard)),
);

// The read finds nobody; a bot row is then written, and another call, which re-reads, runs
// before this read's answer is stored. What the first read found must not be kept.
const raceWith = Effect.fnUntraced(function* (key: string, botFirst: boolean) {
  const guard = yield* BotActionGuardTag.BotActionGuard;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  if (botFirst) yield* startBot(`${key}-owner`);
  const racing = yield* startPlainThread(`${key}-plain`);
  const other = yield* startPlainThread(`${key}-other`);
  // Warm, so the interference lands on the owner lookup and not on the "any bot" read.
  if (botFirst) yield* guard.check({ threadId: other, action: FORCE_PUSH });
  interfereAfterRead.value = orchestrator
    .dispatch({
      type: "thread.commander.mark",
      commandId: CommandId.make(`mark-${key}-plain`),
      threadId: racing,
    })
    .pipe(
      Effect.andThen(guard.check({ threadId: other, action: FORCE_PUSH })),
      Effect.asVoid,
      Effect.orDie,
    );
  assert.deepEqual(yield* guard.check({ threadId: racing, action: FORCE_PUSH }), {
    decision: "allow",
  });
  assert.equal((yield* guard.check({ threadId: racing, action: FORCE_PUSH })).decision, "hold");
});

it.effect("a bot's thread found mid-read is not hidden by the owner lookup that missed it", () =>
  raceWith("race-owner", true).pipe(Effect.provide(layerRacingGuard)),
);

it.effect("a first bot written mid-read is not hidden by the 'no bots' answer that missed it", () =>
  raceWith("race-first", false).pipe(Effect.provide(layerRacingGuard)),
);

it.effect("the revision moves again once the write that moved it has committed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* startPlainThread("revision-plain");
    const inside = yield* sql.withTransaction(
      orchestrator
        .dispatch({
          type: "thread.commander.mark",
          commandId: CommandId.make("mark-revision-plain"),
          threadId,
        })
        .pipe(Effect.andThen(Effect.sync(() => ProjectionStore.currentBotRevision()))),
    );
    assert.isAbove(ProjectionStore.currentBotRevision(), inside);
  }).pipe(Effect.provide(layerTest)),
);
