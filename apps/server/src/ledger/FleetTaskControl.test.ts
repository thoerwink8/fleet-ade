import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { type FleetSummaryEvent, FleetTaskControlResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTaskControl from "./FleetTaskControl.ts";

const ledgerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
  }),
).pipe(Layer.provideMerge(FleetTaskControl.layerForTest()));

const caller = (environmentId: string) => ({ sessionId: environmentId, environmentId });
const key = (taskId: string, expectedAttempt: number) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  expectedAttempt,
});

// A root and one subtask claimed by machine-a (lease held), plus machine-b
// announcing it accepts the repo.
const seed = Effect.gen(function* () {
  const claims = yield* FleetClaims.FleetClaims;
  const base = { repo: "example/one", issue: 7 };
  yield* claims.claim(caller("machine-a"), { ...base, taskId: "root", idempotencyKey: "r" });
  yield* claims.claim(caller("machine-a"), {
    ...base,
    taskId: "child",
    idempotencyKey: "c",
    parentTaskId: "root",
  });
  yield* claims.heartbeat("machine-b", {
    sequence: 1,
    leases: [],
    accepts: { repos: ["example/one"] },
  });
});

const rowOf = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql`SELECT * FROM node_claims WHERE task_id = ${taskId}`)[0]!;
  });

const attemptOf = (taskId: string) => rowOf(taskId).pipe(Effect.map((row) => Number(row.attempt)));

const setRow = (taskId: string, set: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`UPDATE node_claims SET ${set} WHERE task_id = '${taskId}'`);
  });

const reasonOf = (result: FleetTaskControlResult) =>
  result.outcome === "refused" ? result.reason : result.outcome;

it.effect("并发 stop/stop：恰好一个 done，另一个 already，行只写一次", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    const results = yield* Effect.all(
      [control.stop(key("child", attempt)), control.stop(key("child", attempt))],
      { concurrency: 2 },
    );
    assert.deepStrictEqual(results.map((result) => result.outcome).toSorted(), ["already", "done"]);
    const row = yield* rowOf("child");
    assert.strictEqual(row.task_status, "cancelled");
    assert.strictEqual(row.state, "released");
    assert.strictEqual(Number(row.attempt), attempt);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("并发 redispatch/redispatch：恰好一个 done，另一个 already，只多一次 attempt", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    yield* control.stop(key("child", attempt));
    const results = yield* Effect.all(
      [control.redispatch(key("child", attempt)), control.redispatch(key("child", attempt))],
      { concurrency: 2 },
    );
    assert.deepStrictEqual(results.map((result) => result.outcome).toSorted(), ["already", "done"]);
    assert.strictEqual(yield* attemptOf("child"), attempt + 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("stop 之后能 redispatch：回到 working，派给声明过的电脑", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    assert.strictEqual((yield* control.stop(key("child", attempt))).outcome, "done");
    assert.strictEqual((yield* control.redispatch(key("child", attempt))).outcome, "done");
    const row = yield* rowOf("child");
    assert.strictEqual(row.task_status, "working");
    assert.strictEqual(row.holder_environment, "machine-b");
    assert.strictEqual(Number(row.attempt), attempt + 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("根活行：stop 和 redispatch 都回 refused:not-subtask，行一字不变", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    yield* setRow("root", "lease_until = '1970-01-01T00:00:00.000Z'");
    const before = yield* rowOf("root");
    const attempt = Number(before.attempt);
    for (const result of [
      yield* control.stop(key("root", attempt)),
      yield* control.redispatch(key("root", attempt)),
    ]) {
      assert.strictEqual(reasonOf(result), "not-subtask");
    }
    assert.deepStrictEqual(yield* rowOf("root"), before);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("refused 原因：still-running、parent-ended、no-machine、completed、不存在的行", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const summary = yield* FleetSummary.FleetSummary;
    const attempt = yield* attemptOf("child");

    // Lease still held: redispatch would run two copies.
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "still-running");

    // Parent ended: the line is over.
    yield* setRow("root", "task_status = 'completed'");
    yield* setRow("child", "task_status = 'failed', state = 'released'");
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "parent-ended");
    yield* setRow("root", "task_status = 'working'");

    // No machine: the only declaring heartbeat is older than the online window.
    yield* TestClock.adjust("200 seconds");
    const revisionBefore = yield* snapshotRevision(summary);
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "no-machine");
    // Nothing was assigned, so no synthesized row and no change recorded.
    assert.strictEqual(yield* snapshotRevision(summary), revisionBefore);
    assert.strictEqual((yield* rowOf("child")).task_status, "failed");

    // Completed: neither control touches it.
    yield* setRow("child", "task_status = 'completed'");
    assert.strictEqual(reasonOf(yield* control.stop(key("child", attempt))), "completed");
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "completed");

    // Not a row at all.
    assert.strictEqual(reasonOf(yield* control.stop(key("ghost", 0))), "not-subtask");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("parent chain 成环：redispatch 回 parent-ended，不挂住事务", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    // fleet_claim accepts any parentTaskId over MCP, so a cyclic chain is a
    // state production can hold: child -> root -> child. Redispatch must answer
    // parent-ended; before the fix it spun inside the write transaction and
    // wedged the ledger connection.
    yield* setRow("root", "parent_task_id = 'child'");
    yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "parent-ended");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("refused:not-coordinator：别的机器持有任期时不写，行不变", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    const attempt = yield* attemptOf("child");
    const before = yield* rowOf("child");
    yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 5, "someone-else");
    for (const result of [
      yield* control.stop(key("child", attempt)),
      yield* control.redispatch(key("child", attempt)),
    ]) {
      assert.deepStrictEqual(result, { outcome: "refused", reason: "not-coordinator" });
    }
    assert.deepStrictEqual(yield* rowOf("child"), before);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("过期的 expectedAttempt：stop 和 redispatch 都回 already，不动新一轮", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    yield* control.stop(key("child", attempt));
    yield* control.redispatch(key("child", attempt));
    const before = yield* rowOf("child");
    assert.strictEqual((yield* control.stop(key("child", attempt))).outcome, "already");
    assert.strictEqual((yield* control.redispatch(key("child", attempt))).outcome, "already");
    assert.deepStrictEqual(yield* rowOf("child"), before);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("结果经真实 Schema 编码再解码不变", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const attempt = yield* attemptOf("child");
    const wire = Schema.fromJsonString(FleetTaskControlResult);
    for (const result of [
      yield* control.stop(key("child", attempt)),
      yield* control.stop(key("child", attempt)),
      yield* control.redispatch(key("root", 0)),
    ]) {
      const encoded = yield* Schema.encodeEffect(wire)(result);
      assert.deepStrictEqual(yield* Schema.decodeEffect(wire)(encoded), result);
    }
  }).pipe(Effect.provide(ledgerLayer)),
);

const firstEvent = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.runCollect(stream.pipe(Stream.take(1))).pipe(Effect.map((events) => events[0]));

const snapshotRevision = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.gen(function* () {
    const event = yield* firstEvent(yield* summary.subscribe({}));
    if (event?.type !== "snapshot") throw new Error("Expected snapshot");
    return event.revision;
  });

const unblock = {
  type: "upsert-adhoc" as const,
  threadId: "unblock",
  title: "unblock",
  sessionRun: "running" as const,
  reason: "working",
  needsYou: false,
  lastProgress: "",
};

it.effect("create 在同一次写里发看板行：记下一条看板变更", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const claims = yield* FleetClaims.FleetClaims;
      const terms = yield* CoordinatorTerm.CoordinatorTerm;
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
      yield* claims.claim(caller("machine-a"), {
        repo: "example/one",
        issue: 7,
        taskId: "root",
        idempotencyKey: "r",
      });
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      const before = yield* snapshotRevision(summary);
      const result = yield* control.create({
        repo: "example/one",
        issue: 7,
        taskId: "new-child",
        parentTaskId: "root",
        title: "New child",
        message: "do the thing",
      });
      assert.strictEqual(result.outcome, "created");
      // The announcement is a recorded change: replaying from the old cursor yields it.
      assert(
        (yield* snapshotRevision(summary)) > before,
        "create must record a board change in the same write",
      );
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect("重派成功后订阅方收到合成行，和随后快照里的那一行逐字相等", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      const before = yield* snapshotRevision(summary);
      // Subscribed ahead of the write at the current revision: the first event
      // can only arrive live, never from replay.
      const live = yield* summary.subscribe({ cursor: before });
      // Events buffer in the subscription: no consumer needs to run ahead.
      const attempt = yield* attemptOf("child");
      assert.strictEqual((yield* control.redispatch(key("child", attempt))).outcome, "done");
      const snapshot = yield* firstEvent(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const synthesized = snapshot.rows.find((row) => row.taskId === "child");
      assert(synthesized !== undefined, "snapshot must carry the synthesized row");
      assert.strictEqual(synthesized.environmentId, "machine-b");
      // Guarantees the live stream terminates even if the redispatch wrote no change.
      yield* summary.report("machine-b", unblock);
      const change = yield* firstEvent(live);
      assert(change?.type === "upsert", "the live change must be the synthesized-row upsert");
      assert.deepStrictEqual(change.row, synthesized);
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect(
  "cross-machine redispatch tombstones the live synthesized row of the skipped holder",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
        const control = yield* FleetTaskControl.FleetTaskControl;
        const summary = yield* FleetSummary.FleetSummary;
        assert.strictEqual(
          (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
        yield* sql`DELETE FROM fleet_environment_heartbeats WHERE environment_id = 'machine-b'`;
        yield* sql`INSERT INTO fleet_environment_heartbeats (environment_id, last_seen, accepts_json)
        VALUES ('machine-c', ${DateTime.formatIso(DateTime.makeUnsafe(0))}, '{"repos":["example/one"]}')`;
        const before = yield* snapshotRevision(summary);
        const live = yield* summary.subscribe({ cursor: before });
        assert.strictEqual(
          (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        yield* summary.report("machine-c", unblock);
        const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
        const tombstone = events.find((event) => event.type === "tombstone");
        assert(
          tombstone?.type === "tombstone",
          "the skipped holder's synthesized row must be tombstoned",
        );
        assert.strictEqual(tombstone.key.environmentId, "machine-b");
        assert.strictEqual(tombstone.key.taskId, "child");
      }).pipe(Effect.provide(ledgerLayer)),
    ),
);

it.effect("redispatching a row that was never an unpicked assignment tombstones nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
      assert.strictEqual(
        (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
        "done",
      );
      yield* summary.report("machine-b", unblock);
      const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
      assert.deepStrictEqual(
        events.map((event) => event.type),
        ["upsert", "upsert"],
      );
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect("redispatching an assignment the holder already picked up tombstones nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      assert.strictEqual(
        (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
        "done",
      );
      // machine-b picked the assignment up, then went quiet; machine-c is online.
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z', picked_up = 1");
      yield* sql`DELETE FROM fleet_environment_heartbeats WHERE environment_id = 'machine-b'`;
      yield* sql`INSERT INTO fleet_environment_heartbeats (environment_id, last_seen, accepts_json)
        VALUES ('machine-c', ${DateTime.formatIso(DateTime.makeUnsafe(0))}, '{"repos":["example/one"]}')`;
      const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
      assert.strictEqual(
        (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
        "done",
      );
      yield* summary.report("machine-c", unblock);
      const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
      assert.deepStrictEqual(
        events.map((event) => event.type),
        ["upsert", "upsert"],
      );
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect.each(["failed", "interrupted"] as const)(
  "redispatching an assignment that was picked up and then %s tombstones the old row",
  (status) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
        const control = yield* FleetTaskControl.FleetTaskControl;
        const summary = yield* FleetSummary.FleetSummary;
        assert.strictEqual(
          (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        yield* setRow(
          "child",
          `lease_until = '1970-01-01T00:00:00.000Z', picked_up = 1, task_status = '${status}', pickup_failure = 'diverged'`,
        );
        yield* sql`DELETE FROM fleet_environment_heartbeats WHERE environment_id = 'machine-b'`;
        yield* sql`INSERT INTO fleet_environment_heartbeats (environment_id, last_seen, accepts_json)
        VALUES ('machine-c', ${DateTime.formatIso(DateTime.makeUnsafe(0))}, '{"repos":["example/one"]}')`;
        const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
        assert.strictEqual(
          (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        yield* summary.report("machine-c", unblock);
        const events = yield* Stream.runCollect(live.pipe(Stream.take(3)));
        const tombstone = events.find((event) => event.type === "tombstone");
        assert(tombstone?.type === "tombstone", "the failed row of the old holder must go");
        assert.strictEqual(tombstone.key.environmentId, "machine-b");
        assert.strictEqual(tombstone.key.taskId, "child");
      }).pipe(Effect.provide(ledgerLayer)),
    ),
);

it.effect(
  "redispatching a stopped reported row to the same machine keeps the new row live through the next sweep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const claims = yield* FleetClaims.FleetClaims;
        const control = yield* FleetTaskControl.FleetTaskControl;
        const summary = yield* FleetSummary.FleetSummary;
        yield* sql`DELETE FROM fleet_environment_heartbeats WHERE environment_id = 'machine-b'`;
        yield* claims.heartbeat("machine-a", {
          sequence: 1,
          leases: [],
          accepts: { repos: ["example/one"] },
        });
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child",
          threadId: "child-thread",
          title: "child",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "",
        });
        yield* sql`UPDATE fleet_summary_rows SET attempt = 1 WHERE task_id = 'child'`;
        yield* control.stop(key("child", yield* attemptOf("child")));
        const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
        assert.strictEqual(
          (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        yield* summary.sweepStale;
        yield* summary.report("machine-b", unblock);
        const events = yield* Stream.runCollect(
          live.pipe(
            Stream.takeUntil(
              (event) => event.type === "upsert" && event.row.threadId === "unblock",
            ),
          ),
        );
        assert.strictEqual(
          events.some((event) => event.type === "tombstone"),
          false,
        );
        const snapshot = yield* firstEvent(yield* summary.subscribe({}));
        if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
        const row = snapshot.rows.find((candidate) => candidate.taskId === "child");
        assert(row !== undefined, "the new attempt stays on the board");
        assert.strictEqual(row.attempt, 2);
      }).pipe(Effect.provide(ledgerLayer)),
    ),
);

const stopAssigned = (prepare: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      assert.strictEqual(
        (yield* control.redispatch(key("child", yield* attemptOf("child")))).outcome,
        "done",
      );
      if (prepare !== "") yield* setRow("child", prepare);
      const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
      assert.strictEqual(
        (yield* control.stop(key("child", yield* attemptOf("child")))).outcome,
        "done",
      );
      // Guarantees the live stream terminates even if the stop wrote no change.
      yield* summary.report("machine-b", unblock);
      const events = yield* Stream.runCollect(
        live.pipe(
          Stream.takeUntil((event) => event.type === "upsert" && event.row.threadId === "unblock"),
        ),
      );
      const snapshot = yield* firstEvent(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      return { events, snapshot };
    }).pipe(Effect.provide(ledgerLayer)),
  );

const stoppedUpsert = (
  events: ReadonlyArray<FleetSummaryEvent>,
  snapshot: Extract<FleetSummaryEvent, { type: "snapshot" }>,
) => {
  const upsert = events.find((event) => event.type === "upsert" && event.row.taskId === "child");
  assert(upsert?.type === "upsert", "an open board must be told the row is stopped");
  assert.strictEqual(upsert.row.taskStatus, "cancelled");
  assert.strictEqual(
    events.some((event) => event.type === "tombstone"),
    false,
  );
  const kept = snapshot.rows.find((row) => row.taskId === "child");
  assert(kept !== undefined, "the stopped row stays in the next snapshot");
  assert.strictEqual(kept.taskStatus, "cancelled");
  return upsert.row;
};

it.effect("stopping an unpicked assignment upserts its synthesized row as stopped", () =>
  Effect.gen(function* () {
    const { events, snapshot } = yield* stopAssigned("");
    const row = stoppedUpsert(events, snapshot);
    assert.strictEqual(row.environmentId, "machine-b");
  }),
);

it.effect.each(["failed", "interrupted"] as const)(
  "stopping an assignment that was picked up and then %s upserts its synthesized row as stopped",
  (status) =>
    Effect.gen(function* () {
      const { events, snapshot } = yield* stopAssigned(
        `picked_up = 1, task_status = '${status}', pickup_failure = 'diverged'`,
      );
      stoppedUpsert(events, snapshot);
    }),
);

it.effect(
  "stopping a running subtask whose holder reported its own row upserts that row as stopped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seed;
        const control = yield* FleetTaskControl.FleetTaskControl;
        const summary = yield* FleetSummary.FleetSummary;
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child",
          threadId: "child-thread",
          title: "child",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "",
        });
        const live = yield* summary.subscribe({ cursor: yield* snapshotRevision(summary) });
        assert.strictEqual(
          (yield* control.stop(key("child", yield* attemptOf("child")))).outcome,
          "done",
        );
        const change = yield* firstEvent(live);
        assert(change?.type === "upsert");
        assert.strictEqual(change.row.threadId, "child-thread");
        assert.strictEqual(change.row.taskStatus, "cancelled");
        const snapshot = yield* firstEvent(yield* summary.subscribe({}));
        if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
        assert.strictEqual(
          snapshot.rows.find((row) => row.taskId === "child")?.taskStatus,
          "cancelled",
        );
      }).pipe(Effect.provide(ledgerLayer)),
    ),
);

it.effect("重派被拒时不记变更：revision 不前进，订阅方收不到合成行", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      const before = yield* snapshotRevision(summary);
      const live = yield* summary.subscribe({ cursor: before });
      // Events buffer in the subscription: no consumer needs to run ahead.
      const attempt = yield* attemptOf("root");
      const result = yield* control.redispatch(key("root", attempt));
      assert.strictEqual(result.outcome, "refused");
      assert.strictEqual(yield* snapshotRevision(summary), before);
      yield* summary.report("machine-b", unblock);
      const change = yield* firstEvent(live);
      assert(change?.type === "upsert");
      assert.strictEqual(change.row.threadId, "unblock");
      assert.strictEqual(change.row.taskId, undefined);
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect("从重派之前的 revision 续传，回放里带着这条合成行变更", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed;
      yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
      const control = yield* FleetTaskControl.FleetTaskControl;
      const summary = yield* FleetSummary.FleetSummary;
      const before = yield* snapshotRevision(summary);
      const attempt = yield* attemptOf("child");
      assert.strictEqual((yield* control.redispatch(key("child", attempt))).outcome, "done");
      yield* summary.report("machine-b", unblock);
      const replayed = yield* firstEvent(yield* summary.subscribe({ cursor: before }));
      assert(replayed?.type === "upsert", "the replay must start with the synthesized-row upsert");
      assert.strictEqual(replayed.row.taskId, "child");
      assert.strictEqual(replayed.row.environmentId, "machine-b");
      assert.strictEqual(replayed.row.parentTaskId, "root");
    }).pipe(Effect.provide(ledgerLayer)),
  ),
);

it.effect("重派写入过期：行已被别的写入方派走时回 already，不记变更", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* setRow("child", "lease_until = '1970-01-01T00:00:00.000Z'");
    const sql = yield* SqlClient.SqlClient;
    // A racing writer assigns the row between this call's read and its write: the
    // trigger lands that assignment and drops the write, which then matches no row.
    yield* sql`
      CREATE TEMP TRIGGER racing_writer BEFORE UPDATE ON node_claims
      WHEN OLD.task_id = 'child' AND NEW.claimed_by = 'redispatch'
      BEGIN
        UPDATE node_claims SET claimed_by = 'redispatch', holder_environment = 'machine-b',
          lease_until = '2999-01-01T00:00:00.000Z', state = 'running', attempt = attempt + 1,
          picked_up = 0
        WHERE task_id = 'child';
        SELECT RAISE(IGNORE);
      END
    `;
    const control = yield* FleetTaskControl.FleetTaskControl;
    const summary = yield* FleetSummary.FleetSummary;
    const attempt = yield* attemptOf("child");
    const before = yield* snapshotRevision(summary);
    assert.strictEqual((yield* control.redispatch(key("child", attempt))).outcome, "already");
    // The racing writer's assignment is the racing writer's to announce.
    assert.strictEqual(yield* attemptOf("child"), attempt + 1);
    assert.strictEqual(yield* snapshotRevision(summary), before);
  }).pipe(Effect.provide(ledgerLayer)),
);
