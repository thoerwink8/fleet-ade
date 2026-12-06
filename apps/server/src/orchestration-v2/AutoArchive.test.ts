import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  AUTO_ARCHIVE_DAY_MS,
  autoArchiveActivityMs,
  isAutoArchiveEligible,
  resolveAutoArchiveAfterDays,
} from "./AutoArchive.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const NOW = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const NOW_MS = DateTime.toEpochMillis(NOW);
const IDLE_BEFORE_MS = NOW_MS - 14 * AUTO_ARCHIVE_DAY_MS;
const LONG_AGO = DateTime.makeUnsafe(IDLE_BEFORE_MS - 10 * AUTO_ARCHIVE_DAY_MS);

const facts = (
  overrides: Partial<ProjectionStore.ProjectionAutoArchiveFacts> = {},
): ProjectionStore.ProjectionAutoArchiveFacts => ({
  threadId: ThreadId.make("thread:auto-archive"),
  createdAt: LONG_AGO,
  unarchivedAt: null,
  pinnedAt: null,
  snoozedUntil: null,
  lastSnoozeWakeAt: null,
  latestUserMessageAt: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  hasLiveRun: false,
  hasActiveDelegatedTask: false,
  hasPendingRuntimeRequest: false,
  ...overrides,
});
const eligible = (overrides: Partial<ProjectionStore.ProjectionAutoArchiveFacts> = {}) =>
  isAutoArchiveEligible(facts(overrides), NOW_MS, IDLE_BEFORE_MS);
const ms = (value: number) => DateTime.makeUnsafe(value);

describe("resolveAutoArchiveAfterDays", () => {
  it("keeps whole days from 1 to 365 and reads everything else as off", () => {
    for (const days of [1, 14, 365]) assert.equal(resolveAutoArchiveAfterDays(days), days);
    for (const bad of [
      0,
      -1,
      0.5,
      14.5,
      366,
      1e9,
      Number.NaN,
      Infinity,
      "14",
      null,
      undefined,
      {},
    ]) {
      assert.isNull(resolveAutoArchiveAfterDays(bad), String(bad));
    }
  });
});

describe("isAutoArchiveEligible", () => {
  it("archives only when the last activity is strictly before the threshold", () => {
    assert.isTrue(eligible({ latestUserMessageAt: ms(IDLE_BEFORE_MS - 1) }));
    assert.isFalse(
      eligible({ latestUserMessageAt: ms(IDLE_BEFORE_MS) }),
      "exactly at the threshold",
    );
    assert.isFalse(eligible({ latestUserMessageAt: ms(IDLE_BEFORE_MS + 1) }));
  });

  it("counts creation, unarchive, a user message and each run time as activity", () => {
    assert.isTrue(eligible());
    assert.isFalse(eligible({ createdAt: ms(IDLE_BEFORE_MS + 1) }));
    for (const field of [
      "unarchivedAt",
      "lastSnoozeWakeAt",
      "latestUserMessageAt",
      "latestRunRequestedAt",
      "latestRunStartedAt",
      "latestRunCompletedAt",
    ] as const) {
      assert.isFalse(eligible({ [field]: ms(IDLE_BEFORE_MS + 1) }), field);
      assert.isTrue(eligible({ [field]: ms(IDLE_BEFORE_MS - 1) }), field);
    }
    assert.equal(
      autoArchiveActivityMs(
        facts({
          latestUserMessageAt: ms(IDLE_BEFORE_MS - 5),
          latestRunCompletedAt: ms(IDLE_BEFORE_MS - 2),
        }),
      ),
      IDLE_BEFORE_MS - 2,
    );
  });

  it("leaves a thread with a live run alone", () => {
    assert.isFalse(eligible({ hasLiveRun: true }));
  });

  it("leaves a thread with an active delegated child alone", () => {
    assert.isFalse(eligible({ hasActiveDelegatedTask: true }));
  });

  it("leaves a thread waiting on an answer alone", () => {
    assert.isFalse(eligible({ hasPendingRuntimeRequest: true }));
  });

  it("leaves a pinned thread alone", () => {
    assert.isFalse(eligible({ pinnedAt: LONG_AGO }));
  });

  it("leaves a snoozed thread alone until the snooze ends", () => {
    assert.isFalse(eligible({ snoozedUntil: ms(NOW_MS + 1) }));
    assert.isFalse(eligible({ snoozedUntil: ms(NOW_MS + 1), createdAt: LONG_AGO }));
  });

  it("uses the original activity after a snooze expires", () => {
    assert.isTrue(eligible({ snoozedUntil: ms(NOW_MS) }));
    assert.isTrue(eligible({ snoozedUntil: ms(NOW_MS - 1) }));
  });
});

const layerSql = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:auto-archive:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:auto-archive"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: LONG_AGO,
    updatedAt: LONG_AGO,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: LONG_AGO,
    payload: thread,
  });
  return threadId;
});

const sendMessage = Effect.fn(function* (
  threadId: ThreadId,
  name: string,
  at: DateTime.Utc,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const id = MessageId.make(`message:${threadId}:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${id}`),
    type: "message.updated",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id,
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: name,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
      ...overrides,
    },
  });
  return id;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  ordinal: number,
  userMessageId: MessageId,
  status: OrchestrationV2Run["status"],
  at: DateTime.Utc,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  const finished = ["completed", "failed", "rolled_back"].includes(status);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at,
      startedAt: status === "queued" ? null : at,
      completedAt: finished ? at : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  return runId;
});

const readFacts = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const [row] = yield* store.getAutoArchiveFacts(threadId);
    assert.isDefined(row);
    return row!;
  });
const iso = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));

describe("getAutoArchiveFacts", () => {
  it.effect("lists unarchived listed threads, settled ones included", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const plain = yield* createThread("plain");
      const settled = yield* createThread("settled", {
        settledOverride: "settled",
        settledAt: LONG_AGO,
      });
      const parent = yield* createThread("parent");
      yield* createThread("archived", { archivedAt: LONG_AGO });
      yield* createThread("deleted", { deletedAt: LONG_AGO });
      yield* createThread("subagent", {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      });
      yield* createThread("side-chat", {
        lineage: {
          parentThreadId: parent,
          relationshipToParent: "fork",
          rootThreadId: parent,
          sideChat: true,
        },
      });
      assert.deepEqual(
        new Set((yield* store.getAutoArchiveFacts()).map((row) => row.threadId)),
        new Set([plain, settled, parent]),
      );
      assert.deepEqual(
        (yield* store.getAutoArchiveFacts(plain)).map((row) => row.threadId),
        [plain],
      );
      assert.deepEqual(yield* store.getAutoArchiveFacts(ThreadId.make("thread:missing")), []);
    }).pipe(Effect.provide(layerSql)),
  );

  it.effect("reads pin, snooze, unarchive time and creation from the thread", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("fields", {
        pinnedAt: NOW,
        snoozedUntil: NOW,
        lastSnoozeWakeAt: NOW,
        unarchivedAt: NOW,
      });
      const row = yield* readFacts(threadId);
      assert.equal(iso(row.pinnedAt), DateTime.formatIso(NOW));
      assert.equal(iso(row.snoozedUntil), DateTime.formatIso(NOW));
      assert.equal(iso(row.lastSnoozeWakeAt), DateTime.formatIso(NOW));
      assert.equal(iso(row.unarchivedAt), DateTime.formatIso(NOW));
      assert.equal(iso(row.createdAt), DateTime.formatIso(LONG_AGO));
      const bare = yield* readFacts(yield* createThread("bare"));
      assert.isNull(bare.pinnedAt);
      assert.isNull(bare.lastSnoozeWakeAt);
      assert.isNull(bare.unarchivedAt);
    }).pipe(Effect.provide(layerSql)),
  );

  it.effect("flags a live run in any unfinished status and a pending runtime request", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      for (const status of ["preparing", "queued", "starting", "running", "waiting"] as const) {
        const threadId = yield* createThread(`run-${status}`);
        yield* createRun(
          threadId,
          1,
          yield* sendMessage(threadId, "go", LONG_AGO),
          status,
          LONG_AGO,
        );
        assert.isTrue((yield* readFacts(threadId)).hasLiveRun, status);
      }
      for (const status of ["completed", "failed", "interrupted", "cancelled"] as const) {
        const threadId = yield* createThread(`run-${status}`);
        yield* createRun(
          threadId,
          1,
          yield* sendMessage(threadId, "go", LONG_AGO),
          status,
          LONG_AGO,
        );
        assert.isFalse((yield* readFacts(threadId)).hasLiveRun, status);
      }
      const asking = yield* createThread("asking");
      const request = {
        id: RuntimeRequestId.make("request:auto-archive"),
        nodeId: NodeId.make("node:auto-archive"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "not_resumable" as const, reason: "Process stopped" },
        createdAt: LONG_AGO,
        resolvedAt: null,
      };
      const apply = (
        payload:
          | typeof request
          | (Omit<typeof request, "status" | "resolvedAt"> & {
              readonly status: "resolved";
              readonly resolvedAt: DateTime.Utc;
            }),
      ) =>
        store.apply({
          id: EventId.make(`event:request:${payload.status}`),
          type: "runtime-request.updated",
          threadId: asking,
          occurredAt: LONG_AGO,
          payload,
        });
      assert.isFalse((yield* readFacts(asking)).hasPendingRuntimeRequest);
      yield* apply(request);
      assert.isTrue((yield* readFacts(asking)).hasPendingRuntimeRequest);
      yield* apply({ ...request, status: "resolved", resolvedAt: NOW });
      assert.isFalse((yield* readFacts(asking)).hasPendingRuntimeRequest);
    }).pipe(Effect.provide(layerSql)),
  );

  it.effect(
    "ignores idle-compaction turns, so the server's own /compact never counts as activity",
    () =>
      Effect.gen(function* () {
        const recent = DateTime.subtract(NOW, { days: 1 });
        const person = DateTime.subtract(NOW, { days: 20 });
        // The thread's last human turn is 20 days old; /compact turns follow it, written as user messages.
        for (const [name, compactionFields] of [
          ["marked", { createdBy: "user", idleCompaction: "beforeCacheExpires" }],
          ["legacy", { createdBy: "agent", creationSource: "server" }],
        ] as const) {
          const threadId = yield* createThread(`compaction-${name}`);
          const first = yield* sendMessage(threadId, "ask", person);
          yield* createRun(threadId, 1, first, "completed", person);
          const compact = yield* sendMessage(threadId, "compact", recent, {
            text: " /compact ",
            ...compactionFields,
          });
          yield* createRun(threadId, 2, compact, "completed", recent);
          const row = yield* readFacts(threadId);
          assert.equal(iso(row.latestUserMessageAt), DateTime.formatIso(person), name);
          assert.equal(iso(row.latestRunCompletedAt), DateTime.formatIso(person), name);
          assert.isTrue(eligible({ ...row, createdAt: LONG_AGO }), name);
        }
        // A person typing /compact is a person: only the server's marker takes a turn out.
        const typed = yield* createThread("compaction-typed");
        const first = yield* sendMessage(typed, "ask", person);
        yield* createRun(typed, 1, first, "completed", person);
        const compact = yield* sendMessage(typed, "compact", recent, { text: "/compact" });
        yield* createRun(typed, 2, compact, "completed", recent);
        const row = yield* readFacts(typed);
        assert.equal(iso(row.latestUserMessageAt), DateTime.formatIso(recent));
        assert.equal(iso(row.latestRunCompletedAt), DateTime.formatIso(recent));
        assert.isFalse(isAutoArchiveEligible(row, NOW_MS, IDLE_BEFORE_MS));
      }).pipe(Effect.provide(layerSql)),
  );
});
