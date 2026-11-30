import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as FleetClaims from "./FleetClaims.ts";
import * as FleetTasks from "./FleetTasks.ts";

const ledgerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one'), ('other', 'repo')`;
  }),
).pipe(Layer.provideMerge(FleetClaims.layerForTest()));

const caller = (environmentId: string, sessionId = environmentId) => ({
  sessionId,
  environmentId,
});

const claimInput = (taskId: string, idempotencyKey: string, parentTaskId?: string) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  idempotencyKey,
  ...(parentTaskId === undefined ? {} : { parentTaskId }),
});

const leaseInput = (taskId: string, idempotencyKey: string, attempt: number) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  attempt,
  fencing: String(attempt),
  idempotencyKey,
});

// One expired subtask snapshot, exactly what a dispatch round or a manual
// caller reads before handing it to the shared assignment entry.
const seedExpiredSubtask = Effect.gen(function* () {
  const claims = yield* FleetClaims.FleetClaims;
  const sql = yield* SqlClient.SqlClient;
  yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
  yield* claims.claim(caller("machine-a"), claimInput("child", "claim-child", "root"));
  yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'child'`;
  return (yield* sql<FleetTasks.ClaimRow>`
    SELECT * FROM node_claims WHERE task_id = 'child'
  `)[0]!;
});

const presence = (environmentId: string, sequence = 1) =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    yield* claims.heartbeat(environmentId, {
      sequence,
      leases: [],
      accepts: { repos: ["example/one"] },
    });
  });

const rowOf = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql`SELECT * FROM node_claims WHERE task_id = ${taskId}`)[0]!;
  });

const assign = (
  row: FleetTasks.ClaimRow,
  input: { readonly target?: string; readonly activeLeaseCap: number },
) =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      FleetTasks.assign(sql, claims.requireCoordinator, "coordinator", row, input),
    );
  });

it.effect("没有能接的电脑：不回心跳和声明别的仓都不派，行一个字不变", () =>
  Effect.gen(function* () {
    const snapshot = yield* seedExpiredSubtask;
    const before = yield* rowOf("child");

    const silent = yield* assign(snapshot, { activeLeaseCap: 4 });
    assert.strictEqual(silent.outcome, "no-machine");

    // An online machine that never declared this repository is not a candidate.
    const claims = yield* FleetClaims.FleetClaims;
    yield* claims.heartbeat("machine-b", {
      sequence: 1,
      leases: [],
      accepts: { repos: ["other/repo"] },
    });
    const wrongRepo = yield* assign(snapshot, { activeLeaseCap: 4 });
    assert.strictEqual(wrongRepo.outcome, "no-machine");

    const after = yield* rowOf("child");
    assert.deepEqual(after, before);
    assert.strictEqual(after.attempt, 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("两个写入方拿同一份快照：一个派出去，另一个回 stale 且不写", () =>
  Effect.gen(function* () {
    const snapshot = yield* seedExpiredSubtask;
    yield* presence("machine-b");
    yield* presence("machine-c", 2);

    const first = yield* assign(snapshot, { target: "machine-b", activeLeaseCap: 4 });
    const second = yield* assign(snapshot, { target: "machine-c", activeLeaseCap: 4 });
    assert.strictEqual(first.outcome, "assigned");
    if (first.outcome === "assigned") {
      assert.strictEqual(first.attempt, 2);
      assert.strictEqual(first.environmentId, "machine-b");
    }
    assert.strictEqual(second.outcome, "stale");

    const row = yield* rowOf("child");
    assert.strictEqual(row.attempt, 2);
    assert.strictEqual(row.holder_environment, "machine-b");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("快照任何一列变化后都不能覆盖，包括不参与决策的列", () =>
  Effect.gen(function* () {
    const snapshot = yield* seedExpiredSubtask;
    const sql = yield* SqlClient.SqlClient;
    yield* presence("machine-b");
    yield* sql`UPDATE node_claims SET picked_up = 1 WHERE task_id = 'child'`;
    assert.strictEqual((yield* assign(snapshot, { activeLeaseCap: 4 })).outcome, "stale");
    yield* sql`UPDATE node_claims SET picked_up = 0, fencing = 'changed' WHERE task_id = 'child'`;
    assert.strictEqual((yield* assign(snapshot, { activeLeaseCap: 4 })).outcome, "stale");
    // A write the decision rules never read — a renewal in flight — is still
    // part of the snapshot, so the assignment must lose rather than erase it.
    yield* sql`UPDATE node_claims SET fencing = ${snapshot.fencing}, renew_idempotency_key = 'racing-renew'
      WHERE task_id = 'child'`;
    assert.strictEqual((yield* assign(snapshot, { activeLeaseCap: 4 })).outcome, "stale");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("指定目标负载到顶不选它：哪怕别的机器空着也不派，空出来后派给它", () =>
  Effect.gen(function* () {
    const snapshot = yield* seedExpiredSubtask;
    const claims = yield* FleetClaims.FleetClaims;
    // machine-c is online and declared but already at the cap of 1; machine-b
    // is online and idle, so only target restriction can explain a refusal.
    yield* claims.claim(caller("machine-c"), claimInput("busy", "claim-busy"));
    yield* presence("machine-b");
    yield* presence("machine-c", 2);

    const full = yield* assign(snapshot, { target: "machine-c", activeLeaseCap: 1 });
    assert.strictEqual(full.outcome, "no-machine");
    assert.strictEqual((yield* rowOf("child")).attempt, 1);

    yield* claims.release(caller("machine-c"), leaseInput("busy", "release-busy", 1));
    const freed = yield* assign(snapshot, { target: "machine-c", activeLeaseCap: 1 });
    assert.strictEqual(freed.outcome, "assigned");
    if (freed.outcome === "assigned") {
      // machine-b sorts first on a load tie; landing on machine-c proves the
      // explicit target steered the pick.
      assert.strictEqual(freed.environmentId, "machine-c");
    }
    const row = yield* rowOf("child");
    assert.strictEqual(row.attempt, 2);
    assert.strictEqual(row.holder_environment, "machine-c");
  }).pipe(Effect.provide(ledgerLayer)),
);
