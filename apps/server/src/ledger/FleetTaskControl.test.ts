import { assert, it } from "@effect/vitest";
import { FleetTaskControlResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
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
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "no-machine");
    assert.strictEqual((yield* rowOf("child")).task_status, "failed");

    // Completed: neither control touches it.
    yield* setRow("child", "task_status = 'completed'");
    assert.strictEqual(reasonOf(yield* control.stop(key("child", attempt))), "completed");
    assert.strictEqual(reasonOf(yield* control.redispatch(key("child", attempt))), "completed");

    // Not a row at all.
    assert.strictEqual(reasonOf(yield* control.stop(key("ghost", 0))), "not-subtask");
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
