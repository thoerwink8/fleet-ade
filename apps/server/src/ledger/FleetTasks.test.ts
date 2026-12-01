import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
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

const createInput = (taskId: string, message = "do the thing", parentTaskId = "root") => ({
  repo: "example/one",
  issue: 7,
  taskId,
  parentTaskId,
  title: `Task ${taskId}`,
  message,
});

const createFleetTask = (input: FleetTasks.FleetTaskCreateInput) =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    return yield* FleetTasks.create(sql, claims.requireCoordinator, "coordinator", input);
  });

const seedCoordinatorWithRoot = Effect.gen(function* () {
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const claims = yield* FleetClaims.FleetClaims;
  yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
  yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
});

const specCount = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql`SELECT * FROM fleet_task_specs WHERE task_id = ${taskId}`).length;
  });

const claimCount = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql`SELECT * FROM node_claims WHERE task_id = ${taskId}`).length;
  });

it.effect("create：有电脑能接，写下 spec、attempt 0 和派发后的 attempt 1", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    const sql = yield* SqlClient.SqlClient;

    const result = yield* createFleetTask(createInput("child-a"));
    assert.deepEqual(result, {
      outcome: "created",
      dispatch: "assigned",
      environmentId: "machine-b",
      attempt: 1,
    });
    const row = yield* rowOf("child-a");
    assert.strictEqual(row.attempt, 1);
    assert.strictEqual(row.holder_environment, "machine-b");
    assert.strictEqual(row.parent_task_id, "root");
    assert.strictEqual(row.task_status, "working");
    assert.strictEqual(row.picked_up, 0);
    const specs = yield* sql`SELECT * FROM fleet_task_specs WHERE task_id = 'child-a'`;
    assert.strictEqual(specs.length, 1);
    assert.strictEqual(specs[0]!.message, "do the thing");
    assert.strictEqual(specs[0]!.parent_task_id, "root");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：没有电脑能接，任务和 spec 仍在，停在 attempt 0 等空位", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    const result = yield* createFleetTask(createInput("child-a"));
    assert.deepEqual(result, { outcome: "created", dispatch: "no-machine" });
    const row = yield* rowOf("child-a");
    assert.strictEqual(row.attempt, 0);
    assert.strictEqual(row.state, "released");
    assert.strictEqual(row.holder_environment, null);
    assert.strictEqual(yield* specCount("child-a"), 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：同 key 同 message 再调原样返回，不多写一行", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    const first = yield* createFleetTask(createInput("child-a"));
    const before = yield* rowOf("child-a");
    // A second machine appearing must not move the already dispatched task.
    yield* presence("machine-c", 2);
    const second = yield* createFleetTask(createInput("child-a"));
    assert.deepEqual(second, { ...first, outcome: "existing" });
    assert.deepEqual(yield* rowOf("child-a"), before);
    assert.strictEqual(yield* specCount("child-a"), 1);
    assert.strictEqual(yield* claimCount("child-a"), 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：同 key 不同 message 回 spec-mismatch，什么都不写", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    yield* createFleetTask(createInput("child-a"));
    const before = yield* rowOf("child-a");
    const result = yield* createFleetTask(createInput("child-a", "something else"));
    assert.deepEqual(result, { outcome: "refused", reason: "spec-mismatch" });
    assert.deepEqual(yield* rowOf("child-a"), before);
    const sql = yield* SqlClient.SqlClient;
    const specs = yield* sql`SELECT message FROM fleet_task_specs WHERE task_id = 'child-a'`;
    assert.deepEqual(specs, [{ message: "do the thing" }]);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：父链已结束（父、祖先已完成或取消、祖先缺失、父链成环）都拒，不写任何东西", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    const sql = yield* SqlClient.SqlClient;
    yield* createFleetTask(createInput("mid"));

    yield* sql`UPDATE node_claims SET task_status = 'completed' WHERE task_id = 'mid'`;
    const parentDone = yield* createFleetTask(createInput("x1", "m", "mid"));
    assert.deepEqual(parentDone, { outcome: "refused", reason: "parent-ended" });

    // The grandparent ending also ends the line below a live-looking parent.
    yield* sql`UPDATE node_claims SET task_status = 'working' WHERE task_id = 'mid'`;
    yield* sql`UPDATE node_claims SET task_status = 'cancelled' WHERE task_id = 'root'`;
    const grandparent = yield* createFleetTask(createInput("x2", "m", "mid"));
    assert.deepEqual(grandparent, { outcome: "refused", reason: "parent-ended" });

    // Reset both rows; a cyclic ancestor chain ends the line too: fleet_claim
    // accepts any parentTaskId over MCP, so this is a state production can
    // hold. Before the cycle guard worked, create spun and never answered.
    yield* sql`UPDATE node_claims SET task_status = 'working', parent_task_id = 'mid' WHERE task_id = 'root'`;
    const cyclic = yield* createFleetTask(createInput("x3", "m", "mid"));
    assert.deepEqual(cyclic, { outcome: "refused", reason: "parent-ended" });

    yield* sql`UPDATE node_claims SET parent_task_id = NULL WHERE task_id = 'root'`;
    yield* sql`DELETE FROM node_claims WHERE task_id = 'root'`;
    const missingAncestor = yield* createFleetTask(createInput("x4", "m", "mid"));
    assert.deepEqual(missingAncestor, { outcome: "refused", reason: "parent-ended" });

    const unknown = yield* createFleetTask(createInput("x5", "m", "nobody"));
    assert.deepEqual(unknown, { outcome: "refused", reason: "parent-not-found" });
    for (const id of ["x1", "x2", "x3", "x4", "x5"]) {
      assert.strictEqual(yield* specCount(id), 0);
      assert.strictEqual(yield* claimCount(id), 0);
    }
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：任期为 0 或别的机器是协调者都拒，不写任何东西", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
    yield* presence("machine-b");

    // Term 0: requireCoordinator alone would let this through.
    const noTerm = yield* createFleetTask(createInput("child-a"));
    assert.deepEqual(noTerm, { outcome: "refused", reason: "not-coordinator" });

    yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "machine-z");
    const other = yield* createFleetTask(createInput("child-a"));
    assert.deepEqual(other, { outcome: "refused", reason: "not-coordinator" });
    assert.strictEqual(yield* specCount("child-a"), 0);
    assert.strictEqual(yield* claimCount("child-a"), 0);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：taskId 不合法、spec 为空、已有同名非 spec 任务，各自拒绝", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    for (const taskId of ["Bad_ID", "", "a".repeat(41), "has space", "up-Per"]) {
      const result = yield* createFleetTask(createInput(taskId));
      assert.deepEqual(result, { outcome: "refused", reason: "invalid-task-id" });
    }
    const blank = yield* createFleetTask(createInput("child-a", "   "));
    assert.deepEqual(blank, { outcome: "refused", reason: "invalid-spec" });
    assert.strictEqual(yield* specCount("child-a"), 0);

    // An ordinary claim already owns this key; create must not overwrite it.
    const claims = yield* FleetClaims.FleetClaims;
    yield* claims.claim(caller("machine-a"), claimInput("taken", "claim-taken", "root"));
    const before = yield* rowOf("taken");
    const clash = yield* createFleetTask(createInput("taken"));
    assert.deepEqual(clash, { outcome: "refused", reason: "task-exists" });
    assert.deepEqual(yield* rowOf("taken"), before);
    assert.strictEqual(yield* specCount("taken"), 0);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("create：两个调用方同时用同一个 key 和 message，只有一行，结果一致", () =>
  Effect.gen(function* () {
    yield* seedCoordinatorWithRoot;
    yield* presence("machine-b");
    const [left, right] = yield* Effect.all(
      [createFleetTask(createInput("child-a")), createFleetTask(createInput("child-a"))],
      { concurrency: "unbounded" },
    );
    const outcomes = [left.outcome, right.outcome].toSorted();
    assert.deepEqual(outcomes, ["created", "existing"]);
    assert.deepEqual({ ...left, outcome: "x" }, { ...right, outcome: "x" });
    assert.strictEqual(yield* specCount("child-a"), 1);
    assert.strictEqual(yield* claimCount("child-a"), 1);
    assert.strictEqual((yield* rowOf("child-a")).attempt, 1);
  }).pipe(Effect.provide(ledgerLayer)),
);
