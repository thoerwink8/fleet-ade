import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeClaims from "./nodeClaims.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";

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

const input = (taskId: string, idempotencyKey: string, attempt = 1, fencing = "1") => ({
  repo: "example/one",
  issue: 7,
  taskId,
  attempt,
  fencing,
  idempotencyKey,
});

const beat = (
  environmentId: string,
  leases: ReadonlyArray<{ readonly taskId: string; readonly attempt: number }>,
  sequence = 1,
) => ({
  environmentId,
  input: {
    sequence,
    leases: leases.map((lease) => ({
      repo: "example/one",
      issue: 7,
      taskId: lease.taskId,
      attempt: lease.attempt,
      fencing: String(lease.attempt),
    })),
  },
});

it.effect("同一键两台机器并发 claim 只有一个成功", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const results = yield* Effect.all(
      [
        claims.claim(caller("node-a"), input("root", "claim-a")),
        claims.claim(caller("node-b"), input("root", "claim-b")),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(results.map((result) => result.outcome).toSorted(), [
      "already-held",
      "claimed",
    ]);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("不同调用方不能用 fleetId 拆开同一租约键", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const first = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const second = yield* claims.claim(caller("node-b"), input("root", "claim-b"));
    assert.strictEqual(first.outcome, "claimed");
    assert.strictEqual(second.outcome, "already-held");
    assert.strictEqual(second.claim, null);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("同仓不同 taskId 和不同仓可同时成功", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const root = yield* claims.claim(caller("node-a"), input("root", "claim-root"));
    const child = yield* claims.claim(caller("node-b"), input("child-1", "claim-child"));
    const other = yield* claims.claim(caller("node-c"), {
      ...input("root", "claim-other"),
      repo: "other/repo",
    });
    assert.strictEqual(root.outcome, "claimed");
    assert.strictEqual(child.outcome, "claimed");
    assert.strictEqual(other.outcome, "claimed");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("仓名按登记写法归一，非法尾斜杠拒绝", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const canonical = yield* claims.claim(caller("node-a"), {
      ...input("root", "claim-a"),
      repo: "EXAMPLE/ONE",
    });
    assert.strictEqual(canonical.claim?.repo, "example/one");
    assert.strictEqual(
      (yield* claims.claim(caller("node-b"), input("root", "claim-b"))).outcome,
      "already-held",
    );
    const malformed = yield* claims
      .claim(caller("node-c"), { ...input("root", "bad"), repo: "example/one/" })
      .pipe(Effect.flip);
    assert.strictEqual(malformed.reason, "unknown-repo");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("legacy 与机群路径按 repo issue root 互相阻止", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    yield* NodeClaims.apply(
      sql,
      {
        action: "claim",
        repo: "example/one",
        issue: 7,
        title: "单 7",
        claimedBy: "pipeline",
        leaseUntil: "9999-01-01T00:00:00.000Z",
      },
      0,
    );
    assert.strictEqual(
      (yield* claims.claim(caller("node-a"), input("root", "fleet"))).outcome,
      "already-held",
    );
    yield* sql`DELETE FROM node_claims`;
    yield* claims.claim(caller("node-a"), input("root", "fleet"));
    assert.strictEqual(
      (yield* NodeClaims.apply(
        sql,
        {
          action: "claim",
          repo: "example/one",
          issue: 7,
          title: "单 7",
          claimedBy: "pipeline",
          leaseUntil: "9999-01-01T00:00:00.000Z",
        },
        0,
      )).code,
      "engine_has_it",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("同持有者换 claim key 返回当前租约，旧 key 在释放后变 stale", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const first = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const held = yield* claims.claim(caller("node-a"), input("root", "claim-b"));
    assert.strictEqual(held.outcome, "already-held");
    assert.deepEqual(held.claim, first.claim);
    yield* claims.release(caller("node-a"), input("root", "release-a", 1, first.claim!.fencing));
    assert.strictEqual(
      (yield* claims.claim(caller("node-a"), input("root", "claim-a"))).outcome,
      "stale",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("renew 重放只在当前租约仍运行且未过期时幂等", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const lease = input("root", "renew-a", 1, claimed.claim!.fencing);
    const renewed = yield* claims.renew(caller("node-a"), lease);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* claims.renew(caller("node-a"), lease), renewed);
    yield* claims.release(caller("node-a"), { ...lease, idempotencyKey: "release-a" });
    assert.strictEqual((yield* claims.renew(caller("node-a"), lease)).outcome, "stale");
    assert.strictEqual(
      (yield* claims.release(caller("node-a"), { ...lease, idempotencyKey: "release-a" })).outcome,
      "stale",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("旧 attempt 不能修改新 attempt，fencing 随 attempt 递增", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const first = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    assert.strictEqual(first.claim?.fencing, "1");
    const oldLease = input("root", "release-a", 1, first.claim!.fencing);
    yield* claims.release(caller("node-a"), oldLease);
    const second = yield* claims.claim(caller("node-b"), input("root", "claim-b"));
    assert.strictEqual(second.claim?.attempt, 2);
    assert.strictEqual(second.claim?.fencing, "2");
    assert.strictEqual(
      (yield* claims.renew(caller("node-a"), { ...oldLease, idempotencyKey: "renew-old" })).outcome,
      "stale",
    );
    assert.strictEqual(
      (yield* claims.release(caller("node-a"), { ...oldLease, idempotencyKey: "release-old" }))
        .outcome,
      "stale",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("两个文件连接并发 claim 仍只有一个成功", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filename = path.join(directory, "ledger.sqlite");
      const a = Context.get(
        yield* FleetClaims.layerForTest(filename).pipe(Layer.build),
        FleetClaims.FleetClaims,
      );
      const b = Context.get(
        yield* FleetClaims.layerForTest(filename).pipe(Layer.build),
        FleetClaims.FleetClaims,
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      const results = yield* Effect.all(
        [
          a.claim(caller("node-a"), input("root", "a")),
          b.claim(caller("node-b"), input("root", "b")),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result.outcome).toSorted(), [
        "already-held",
        "claimed",
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("一次心跳同时续上自己的租约并拒绝别人的", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const owned = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const foreign = yield* claims.claim(caller("node-b"), input("child-1", "claim-b"));
    const result = yield* claims.heartbeat(
      "node-a",
      beat("node-a", [
        { taskId: "root", attempt: owned.claim!.attempt },
        { taskId: "child-1", attempt: 1 },
        { taskId: "missing", attempt: 1 },
      ]).input,
    );
    assert.deepEqual(
      result.results.map((item) => item.outcome),
      ["renewed", "not-owned", "not-claimed"],
    );
    const sql = yield* SqlClient.SqlClient;
    assert.strictEqual(
      (yield* sql`SELECT environment_id FROM fleet_environment_heartbeats`)[0]?.environment_id,
      "node-a",
    );
    assert.strictEqual(
      (yield* sql<{ readonly lease_until: string }>`
        SELECT lease_until FROM node_claims WHERE task_id = 'child-1'
      `)[0]?.lease_until,
      foreign.claim?.leaseUntil,
    );
    assert.strictEqual(
      (yield* sql<{ readonly holder_environment: string }>`
        SELECT holder_environment FROM node_claims WHERE task_id = 'root'
      `)[0]?.holder_environment,
      "node-a",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("legacy session heartbeat renews its lease without recording an environment", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sessionId = "legacy-session";
    const claimed = yield* claims.claim(caller(sessionId), input("root", "legacy-claim"));
    yield* TestClock.adjust("5 seconds");
    const result = yield* claims.heartbeat(
      sessionId,
      beat(sessionId, [{ taskId: "root", attempt: claimed.claim!.attempt }]).input,
      false,
    );
    assert.strictEqual(result.results[0]?.outcome, "renewed");
    assert.notStrictEqual(result.results[0]?.claim?.leaseUntil, claimed.claim?.leaseUntil);
    const sql = yield* SqlClient.SqlClient;
    const heartbeats = yield* sql`SELECT environment_id FROM fleet_environment_heartbeats`;
    assert.strictEqual(heartbeats.length, 0);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("a proven environment preserves only its own session's legacy leases", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const session = "legacy-session";
    const environment = "real-environment";
    const claimed = yield* claims.claim(caller(session), input("root", "legacy-claim"));
    const lease = input("root", "renew", claimed.claim!.attempt, claimed.claim!.fencing);
    const heartbeat = beat(environment, [
      { taskId: "root", attempt: claimed.claim!.attempt },
    ]).input;
    const otherSession = caller(environment, "other-session");
    const impersonator = caller(session, "other-session");

    assert.strictEqual((yield* claims.renew(otherSession, lease)).outcome, "stale");
    assert.strictEqual((yield* claims.release(impersonator, lease)).outcome, "stale");
    assert.strictEqual(
      (yield* claims.heartbeat(session, heartbeat, false, "other-session")).results[0]?.outcome,
      "not-owned",
    );
    assert.strictEqual(
      (yield* claims.renew(caller(environment, session), lease)).outcome,
      "renewed",
    );
    assert.strictEqual(
      (yield* claims.heartbeat(environment, heartbeat, true, session)).results[0]?.outcome,
      "renewed",
    );
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly environment_id: string }>`
      SELECT environment_id FROM fleet_environment_heartbeats
    `;
    assert.deepEqual(
      rows.map((row) => row.environment_id),
      [environment],
    );
    assert.strictEqual(
      (yield* claims.release(caller(environment, session), { ...lease, idempotencyKey: "release" }))
        .outcome,
      "released",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳不会缩短两小时租约", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const claimed = yield* claims.claim(caller("node-a"), input("root", "long"), {
      leaseMs: 2 * 60 * 60 * 1000,
    });
    yield* TestClock.adjust("5 seconds");
    const result = yield* claims.heartbeat(
      "node-a",
      beat("node-a", [{ taskId: "root", attempt: 1 }]).input,
    );
    assert.strictEqual(result.results[0]?.claim?.leaseUntil, claimed.claim?.leaseUntil);
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly lease_until: string;
    }>`SELECT lease_until FROM node_claims WHERE task_id = 'root'`;
    assert.strictEqual(rows[0]?.lease_until, claimed.claim?.leaseUntil);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳跳过未注册仓库并记录机器心跳，仍续期其他租约", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    const held = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const result = yield* claims.heartbeat("node-a", {
      sequence: 1,
      leases: [
        { repo: "missing/repo", issue: 7, taskId: "root", attempt: 1, fencing: "1" },
        {
          repo: "example/one",
          issue: 7,
          taskId: "root",
          attempt: held.claim!.attempt,
          fencing: held.claim!.fencing,
        },
      ],
    });
    assert.deepEqual(
      result.results.map((item) => item.outcome),
      ["renewed"],
    );
    assert.strictEqual(
      (yield* sql`SELECT environment_id FROM fleet_environment_heartbeats`)[0]?.environment_id,
      "node-a",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("断开 60 秒不能抢，满 90 秒才能领，原机器再续期是 taken-over", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const held = yield* claims.claim(caller("node-a", "session-a"), input("root", "claim-a"));
    yield* TestClock.adjust("60 seconds");
    assert.strictEqual(
      (yield* claims.claim(caller("node-b"), input("root", "claim-b"))).outcome,
      "already-held",
    );
    yield* TestClock.adjust("30 seconds");
    const taken = yield* claims.claim(caller("node-b"), input("root", "claim-b"));
    assert.strictEqual(taken.outcome, "claimed");
    assert.strictEqual(taken.claim?.attempt, 2);
    const again = yield* claims.heartbeat(
      "node-a",
      beat("node-a", [{ taskId: "root", attempt: held.claim!.attempt }]).input,
    );
    assert.strictEqual(again.results[0]?.outcome, "taken-over");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("89 秒发出、91 秒才到的心跳按服务端时钟算过期", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    const held = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const before = (yield* sql<{ readonly lease_until: string }>`
      SELECT lease_until FROM node_claims WHERE task_id = 'root'
    `)[0]?.lease_until;
    yield* TestClock.adjust("89 seconds");
    const request = beat("node-a", [{ taskId: "root", attempt: held.claim!.attempt }]).input;
    yield* TestClock.adjust("2 seconds");
    const late = yield* claims.heartbeat("node-a", request);
    assert.strictEqual(late.results[0]?.outcome, "expired");
    assert.strictEqual(
      (yield* sql<{ readonly lease_until: string }>`
        SELECT lease_until FROM node_claims WHERE task_id = 'root'
      `)[0]?.lease_until,
      before,
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("释放和伪造环境各有自己的结果，且不改租约", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    const held = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    yield* claims.claim(caller("node-b"), input("child-1", "claim-b"));
    yield* claims.release(caller("node-a"), input("root", "release-a", 1, held.claim!.fencing));
    const before =
      yield* sql`SELECT task_id, lease_until, attempt FROM node_claims ORDER BY task_id`;
    const released = yield* claims.heartbeat("node-a", {
      sequence: 5,
      leases: [{ repo: "example/one", issue: 7, taskId: "root", attempt: 1, fencing: "1" }],
    });
    assert.strictEqual(released.results[0]?.outcome, "released");
    const forged = yield* claims.heartbeat("node-c", {
      sequence: 6,
      leases: [{ repo: "example/one", issue: 7, taskId: "child-1", attempt: 1, fencing: "1" }],
    });
    assert.strictEqual(forged.results[0]?.outcome, "not-owned");
    assert.deepEqual(
      yield* sql`SELECT task_id, lease_until, attempt FROM node_claims ORDER BY task_id`,
      before,
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳不改 legacy 行，重放已释放的租约也不再续上", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    yield* NodeClaims.apply(
      sql,
      {
        action: "claim",
        repo: "example/one",
        issue: 8,
        title: "单 8",
        claimedBy: "pipeline",
        leaseUntil: "9999-01-01T00:00:00.000Z",
      },
      0,
    );
    const legacy = yield* claims.heartbeat("node-a", {
      sequence: 1,
      leases: [{ repo: "example/one", issue: 8, taskId: "root", attempt: 1, fencing: "1" }],
    });
    assert.strictEqual(legacy.results[0]?.outcome, "not-owned");
    assert.strictEqual(
      (yield* sql<{ readonly lease_until: string }>`
        SELECT lease_until FROM node_claims WHERE issue = 8
      `)[0]?.lease_until,
      "9999-01-01T00:00:00.000Z",
    );
    const held = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    yield* claims.heartbeat("node-a", beat("node-a", [{ taskId: "root", attempt: 1 }]).input);
    yield* claims.release(caller("node-a"), input("root", "release", 1, held.claim!.fencing));
    const replay = yield* claims.heartbeat(
      "node-a",
      beat("node-a", [{ taskId: "root", attempt: 1 }], 2).input,
    );
    assert.strictEqual(replay.results[0]?.outcome, "released");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("旧 holder_environment=NULL 不再按 session 认领、续期或释放", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    yield* NodeClaims.apply(
      sql,
      {
        action: "claim",
        repo: "example/one",
        issue: 9,
        title: "单 9",
        claimedBy: "session-a",
        leaseUntil: "9999-01-01T00:00:00.000Z",
      },
      0,
    );
    const lease = input("root", "legacy", 1, "1");
    const sameSession = caller("node-a", "session-a");
    const claim = yield* claims.claim(sameSession, {
      ...lease,
      issue: 9,
      idempotencyKey: "claim-new",
    });
    assert.strictEqual(claim.outcome, "already-held");
    assert.strictEqual((yield* claims.renew(sameSession, { ...lease, issue: 9 })).outcome, "stale");
    assert.strictEqual(
      (yield* claims.release(sameSession, { ...lease, issue: 9 })).outcome,
      "stale",
    );
    assert.strictEqual(
      (yield* sql`SELECT holder_environment, state FROM node_claims WHERE issue = 9`)[0]
        ?.holder_environment,
      null,
    );
    assert.strictEqual(
      (yield* sql`SELECT holder_environment, state FROM node_claims WHERE issue = 9`)[0]?.state,
      "running",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);
it.effect("claim 和 renew 使用服务端配置的 fleet lease TTL", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-configured"));
    assert.strictEqual(claimed.claim?.leaseUntil, "1970-01-01T00:00:15.000Z");
    const renewed = yield* claims.renew(
      caller("node-a"),
      input("root", "renew-configured", claimed.claim!.attempt, claimed.claim!.fencing),
    );
    assert.strictEqual(renewed.claim?.leaseUntil, "1970-01-01T00:00:15.000Z");
  }).pipe(
    Effect.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
        }),
      ).pipe(Layer.provideMerge(FleetClaims.layerForTest(":memory:", "coordinator", 15_000))),
    ),
  ),
);

it.effect("协调者是别的机器时领续还和心跳整次拒绝，交回本机后恢复", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    const sql = yield* SqlClient.SqlClient;
    const self = yield* terms.read(CoordinatorTerm.FLEET_TERM_KEY);
    assert.strictEqual(self.term, 0);

    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    assert.strictEqual(claimed.outcome, "claimed");
    const rowsBefore =
      yield* sql`SELECT task_id, state, attempt, lease_until FROM node_claims ORDER BY task_id`;

    assert.strictEqual(
      (yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "node-b", 0, null))._tag,
      "current",
    );

    const claimError = yield* claims
      .claim(caller("node-a"), input("child-1", "claim-child"))
      .pipe(Effect.flip);
    assert.strictEqual(claimError.reason, "not-coordinator");
    const lease = input("root", "renew-a", 1, claimed.claim!.fencing);
    const renewError = yield* claims.renew(caller("node-a"), lease).pipe(Effect.flip);
    assert.strictEqual(renewError.reason, "not-coordinator");
    const releaseError = yield* claims
      .release(caller("node-a"), { ...lease, idempotencyKey: "release-a" })
      .pipe(Effect.flip);
    assert.strictEqual(releaseError.reason, "not-coordinator");
    const heartbeatError = yield* claims
      .heartbeat("node-a", beat("node-a", [{ taskId: "root", attempt: 1 }]).input)
      .pipe(Effect.flip);
    assert.strictEqual(heartbeatError.reason, "not-coordinator");

    assert.deepEqual(
      yield* sql`SELECT task_id, state, attempt, lease_until FROM node_claims ORDER BY task_id`,
      rowsBefore,
    );
    assert.deepEqual(yield* sql`SELECT environment_id FROM fleet_environment_heartbeats`, []);

    assert.strictEqual(
      (yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "coordinator", 1, "node-b"))._tag,
      "current",
    );
    assert.strictEqual((yield* claims.renew(caller("node-a"), lease)).outcome, "renewed");
    assert.strictEqual(
      (yield* claims.claim(caller("node-a"), input("child-1", "claim-child"))).outcome,
      "claimed",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳带更大任期续期被拒且任期行不变，不带任期的心跳照常续", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    assert.strictEqual(
      (yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator"))._tag,
      "current",
    );
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    assert.strictEqual(claimed.outcome, "claimed");

    // The heartbeating machine heard of term 5 somewhere this machine never
    // did. The renewal is refused in the same transaction, and the hint is
    // not durable: the row cannot be rewritten by a heartbeat.
    const newer = beat("node-b", [{ taskId: "root", attempt: 1 }]);
    const refused = yield* claims
      .heartbeat("node-b", { ...newer.input, term: 5 })
      .pipe(Effect.flip);
    assert.strictEqual(refused.reason, "not-coordinator");
    assert.deepEqual(yield* terms.read(CoordinatorTerm.FLEET_TERM_KEY), {
      term: 1,
      coordinatorId: "coordinator",
    });

    const renewed = yield* claims.heartbeat("node-a", newer.input);
    assert.strictEqual(renewed.results[0]?.outcome, "renewed");
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳带相同任期不被发送方名字的平局裁决顶掉协调者", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    assert.strictEqual(
      (yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator"))._tag,
      "current",
    );
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    assert.strictEqual(claimed.outcome, "claimed");

    // node-a sorts after coordinator; observing its id at the same term would
    // win the tie-break and refuse every heartbeat from then on.
    const equal = beat("node-a", [{ taskId: "root", attempt: 1 }]);
    const result = yield* claims.heartbeat("node-a", { ...equal.input, term: 1 });
    assert.strictEqual(result.results[0]?.outcome, "renewed");
    assert.deepEqual(yield* terms.read(CoordinatorTerm.FLEET_TERM_KEY), {
      term: 1,
      coordinatorId: "coordinator",
    });
  }).pipe(Effect.provide(ledgerLayer)),
);

const claimInput = (taskId: string, idempotencyKey: string, parentTaskId?: string) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  idempotencyKey,
  ...(parentTaskId === undefined ? {} : { parentTaskId }),
});

const statusInput = (
  taskId: string,
  attempt: number,
  fencing: string,
  status: "working" | "completed" | "failed" | "interrupted" | "cancelled",
) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  attempt,
  fencing,
  status,
});

it.effect("子任务登记挂在父活下，各自带独立租约 attempt fencing 和状态", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const root = yield* claims.claim(caller("node-a"), claimInput("root", "claim-root"));
    assert.strictEqual(root.outcome, "claimed");
    assert.strictEqual(root.claim?.parentTaskId, undefined);
    assert.strictEqual(root.claim?.status, "working");

    const child1 = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "claim-child-1", "root"),
    );
    assert.strictEqual(child1.outcome, "claimed");
    assert.strictEqual(child1.claim?.parentTaskId, "root");
    assert.strictEqual(child1.claim?.status, "working");
    assert.strictEqual(child1.claim?.attempt, 1);

    const child2 = yield* claims.claim(
      caller("node-c"),
      claimInput("child-2", "claim-child-2", "root"),
    );
    assert.strictEqual(child2.outcome, "claimed");
    assert.strictEqual(child2.claim?.parentTaskId, "root");

    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly task_id: string;
      readonly attempt: number;
      readonly task_status: string;
      readonly parent_task_id: string | null;
    }>`
      SELECT task_id, attempt, task_status, parent_task_id FROM node_claims ORDER BY task_id
    `;
    assert.deepEqual(
      rows.map((row) => [row.task_id, row.attempt, row.task_status, row.parent_task_id]),
      [
        ["child-1", 1, "working", "root"],
        ["child-2", 1, "working", "root"],
        ["root", 1, "working", null],
      ],
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("冲突的父号和自我父号登记被拒绝", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    yield* claims.claim(caller("node-b"), claimInput("child-1", "claim-child-1", "root"));
    const conflict = yield* claims
      .claim(caller("node-c"), claimInput("child-1", "claim-other-parent", "sibling"))
      .pipe(Effect.flip);
    assert.strictEqual(conflict.reason, "parent-mismatch");
    const selfParent = yield* claims
      .claim(caller("node-c"), claimInput("child-2", "claim-self", "child-2"))
      .pipe(Effect.flip);
    assert.strictEqual(selfParent.reason, "parent-mismatch");
    const sql = yield* SqlClient.SqlClient;
    assert.strictEqual((yield* sql`SELECT COUNT(*) AS count FROM node_claims`)[0]?.count, 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("单子任务过期重派只动那个 taskId，兄弟和父活不动", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const root = yield* claims.claim(caller("node-a"), claimInput("root", "claim-root"));
    const child1 = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "claim-child-1", "root"),
    );
    const child2 = yield* claims.claim(
      caller("node-c"),
      claimInput("child-2", "claim-child-2", "root"),
    );
    yield* TestClock.adjust("91 seconds");

    const redispatched = yield* claims.claim(
      caller("node-d"),
      claimInput("child-1", "claim-child-1-again"),
    );
    assert.strictEqual(redispatched.outcome, "claimed");
    assert.strictEqual(redispatched.claim?.attempt, 2);
    assert.strictEqual(redispatched.claim?.fencing, "2");
    assert.strictEqual(redispatched.claim?.parentTaskId, "root");
    assert.strictEqual(redispatched.claim?.holderEnvironment, "node-d");
    assert.strictEqual(redispatched.claim?.status, "working");

    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly task_id: string;
      readonly attempt: number;
      readonly holder_environment: string | null;
      readonly lease_until: string;
    }>`
      SELECT task_id, attempt, holder_environment, lease_until FROM node_claims ORDER BY task_id
    `;
    const byTask = new Map(rows.map((row) => [row.task_id, row]));
    assert.strictEqual(byTask.get("child-2")?.attempt, 1);
    assert.strictEqual(byTask.get("child-2")?.holder_environment, "node-c");
    assert.strictEqual(byTask.get("child-2")?.lease_until, child2.claim?.leaseUntil);
    assert.strictEqual(byTask.get("root")?.attempt, 1);
    assert.strictEqual(byTask.get("root")?.holder_environment, "node-a");
    assert.strictEqual(byTask.get("root")?.lease_until, root.claim?.leaseUntil);
    assert.strictEqual(child1.claim?.attempt, 1);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("同一 taskId 同一 attempt 的重复登记和续期得到确定结果", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const registered = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "register-child-1", "root"),
    );
    yield* TestClock.adjust("10 seconds");
    const replay = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "register-child-1", "root"),
    );
    assert.strictEqual(replay.outcome, "claimed");
    assert.deepEqual(replay.claim, registered.claim);

    const lease = input("child-1", "renew-once", 1, registered.claim!.fencing);
    const renewed = yield* claims.renew(caller("node-b"), lease);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* claims.renew(caller("node-b"), lease), renewed);
    assert.strictEqual(
      (yield* claims.claim(caller("node-b"), claimInput("child-1", "register-child-1", "root")))
        .claim?.attempt,
      1,
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("旧 attempt 的登记重放、续期和状态写都被接管结果拒绝", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const first = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "register-child-1", "root"),
    );
    yield* TestClock.adjust("91 seconds");
    const second = yield* claims.claim(
      caller("node-d"),
      claimInput("child-1", "register-takeover"),
    );
    assert.strictEqual(second.claim?.attempt, 2);

    const replayedRegistration = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "register-child-1", "root"),
    );
    assert.strictEqual(replayedRegistration.outcome, "already-held");
    assert.strictEqual(replayedRegistration.claim, null);

    const oldLease = {
      repo: "example/one",
      issue: 7,
      taskId: "child-1",
      attempt: first.claim!.attempt,
      fencing: first.claim!.fencing,
      idempotencyKey: "renew-old",
    };
    assert.strictEqual((yield* claims.renew(caller("node-b"), oldLease)).outcome, "stale");
    assert.strictEqual(
      (yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", first.claim!.attempt, first.claim!.fencing, "failed"),
      )).outcome,
      "stale",
    );

    const recorded = yield* claims.reportStatus(
      caller("node-d"),
      statusInput("child-1", second.claim!.attempt, second.claim!.fencing, "working"),
    );
    assert.strictEqual(recorded.outcome, "recorded");
    const sql = yield* SqlClient.SqlClient;
    assert.strictEqual(
      (yield* sql`SELECT attempt FROM node_claims WHERE task_id = 'child-1'`)[0]?.attempt,
      2,
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect(
  "状态上报幂等，未接管的过期租约仍收终态，completed 和 cancelled 不再被同 attempt 后写覆盖",
  () =>
    Effect.gen(function* () {
      const claims = yield* FleetClaims.FleetClaims;
      const sql = yield* SqlClient.SqlClient;
      const held = yield* claims.claim(
        caller("node-b"),
        claimInput("child-1", "register-child-1", "root"),
      );
      const report = statusInput("child-1", held.claim!.attempt, held.claim!.fencing, "failed");
      const first = yield* claims.reportStatus(caller("node-b"), report);
      assert.strictEqual(first.outcome, "recorded");
      assert.strictEqual(first.claim?.status, "failed");
      const repeat = yield* claims.reportStatus(caller("node-b"), report);
      assert.strictEqual(repeat.outcome, "recorded");
      assert.strictEqual(repeat.claim?.status, "failed");

      // failed stays correctable: the executor's own later truth wins while the
      // attempt never reached a terminal verdict.
      const corrected = yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", held.claim!.attempt, held.claim!.fencing, "completed"),
      );
      assert.strictEqual(corrected.outcome, "recorded");
      assert.strictEqual(corrected.claim?.status, "completed");

      // Expiry alone must not reopen a completed attempt, and the same attempt's
      // later writes must not overwrite the terminal verdict.
      yield* TestClock.adjust("91 seconds");
      const late = yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", held.claim!.attempt, held.claim!.fencing, "failed"),
      );
      assert.strictEqual(late.outcome, "stale");
      assert.strictEqual(late.claim, null);
      const sameTerminal = yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", held.claim!.attempt, held.claim!.fencing, "completed"),
      );
      assert.strictEqual(sameTerminal.outcome, "recorded");
      assert.strictEqual(sameTerminal.claim?.status, "completed");
      assert.strictEqual(
        (yield* sql`SELECT task_status FROM node_claims WHERE task_id = 'child-1'`)[0]?.task_status,
        "completed",
      );

      // cancelled is terminal the same way: even a completion cannot flip it.
      const stopped = yield* claims.claim(
        caller("node-b"),
        claimInput("child-stopped", "register-stopped", "root"),
      );
      yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-stopped", stopped.claim!.attempt, stopped.claim!.fencing, "cancelled"),
      );
      const flipped = yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-stopped", stopped.claim!.attempt, stopped.claim!.fencing, "completed"),
      );
      assert.strictEqual(flipped.outcome, "stale");
      assert.strictEqual(
        (yield* sql`SELECT task_status FROM node_claims WHERE task_id = 'child-stopped'`)[0]
          ?.task_status,
        "cancelled",
      );
    }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("完成的子任务拒绝重派，失败和取消的子任务到期后可重派，根活不受完成态限制", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const completed = yield* claims.claim(
      caller("node-b"),
      claimInput("child-done", "register-done", "root"),
    );
    yield* claims.reportStatus(
      caller("node-b"),
      statusInput("child-done", completed.claim!.attempt, completed.claim!.fencing, "completed"),
    );
    const failed = yield* claims.claim(
      caller("node-b"),
      claimInput("child-failed", "register-failed", "root"),
    );
    yield* claims.reportStatus(
      caller("node-b"),
      statusInput("child-failed", failed.claim!.attempt, failed.claim!.fencing, "failed"),
    );
    const root = yield* claims.claim(caller("node-a"), claimInput("root", "register-root"));
    yield* claims.reportStatus(
      caller("node-a"),
      statusInput("root", root.claim!.attempt, root.claim!.fencing, "completed"),
    );
    yield* TestClock.adjust("91 seconds");

    const blocked = yield* claims.claim(caller("node-c"), claimInput("child-done", "claim-done"));
    assert.strictEqual(blocked.outcome, "already-completed");
    // Another machine learns that the task is finished, not who holds or held it;
    // same visibility rule as already-held.
    assert.strictEqual(blocked.claim, null);
    const byHolder = yield* claims.claim(
      caller("node-b"),
      claimInput("child-done", "claim-done-b"),
    );
    assert.strictEqual(byHolder.outcome, "already-completed");
    assert.strictEqual(byHolder.claim?.attempt, 1);
    const redispatched = yield* claims.claim(
      caller("node-c"),
      claimInput("child-failed", "claim-failed"),
    );
    assert.strictEqual(redispatched.outcome, "claimed");
    assert.strictEqual(redispatched.claim?.attempt, 2);
    assert.strictEqual(redispatched.claim?.status, "working");
    const rootAgain = yield* claims.claim(caller("node-a"), claimInput("root", "claim-root-2"));
    assert.strictEqual(rootAgain.outcome, "claimed");
    assert.strictEqual(rootAgain.claim?.attempt, 2);

    const sql = yield* SqlClient.SqlClient;
    assert.strictEqual(
      (yield* sql`SELECT attempt FROM node_claims WHERE task_id = 'child-done'`)[0]?.attempt,
      1,
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("同机重领新 attempt 后，旧 attempt 的续期和状态写被 fencing 拒绝", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const first = yield* claims.claim(
      caller("node-b"),
      claimInput("child-1", "register-first", "root"),
    );
    yield* TestClock.adjust("91 seconds");
    const second = yield* claims.claim(caller("node-b"), claimInput("child-1", "register-second"));
    assert.strictEqual(second.claim?.attempt, 2);
    assert.strictEqual(second.claim?.holderEnvironment, "node-b");

    assert.strictEqual(
      (yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", first.claim!.attempt, first.claim!.fencing, "completed"),
      )).outcome,
      "stale",
    );
    const oldLease = {
      repo: "example/one",
      issue: 7,
      taskId: "child-1",
      attempt: first.claim!.attempt,
      fencing: first.claim!.fencing,
      idempotencyKey: "renew-old",
    };
    assert.strictEqual((yield* claims.renew(caller("node-b"), oldLease)).outcome, "stale");
    assert.strictEqual(
      (yield* claims.reportStatus(
        caller("node-b"),
        statusInput("child-1", second.claim!.attempt, second.claim!.fencing, "failed"),
      )).outcome,
      "recorded",
    );
    const sql = yield* SqlClient.SqlClient;
    assert.strictEqual(
      (yield* sql`SELECT task_status FROM node_claims WHERE task_id = 'child-1'`)[0]?.task_status,
      "failed",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("confirm 按 attempt 和 fencing 回答，过期和释放不失租约，接管和重领翻转答案", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    const lease = {
      repo: "example/one",
      issue: 7,
      taskId: "root",
      attempt: claimed.claim!.attempt,
      fencing: claimed.claim!.fencing,
    };
    assert.strictEqual(yield* claims.confirm(lease), "held");
    assert.strictEqual(yield* claims.confirm({ ...lease, taskId: "missing" }), "missing");
    assert.strictEqual(yield* claims.confirm({ ...lease, fencing: "not-the-fencing" }), "mismatch");

    // Expiry alone forfeits nothing: nothing else can hold the row until a new
    // claim bumps the attempt.
    yield* TestClock.adjust("91 seconds");
    assert.strictEqual(yield* claims.confirm(lease), "held");

    // A release without a competing claim keeps the row the attempt owns.
    yield* claims.release(caller("node-a"), { ...lease, idempotencyKey: "release-a" });
    assert.strictEqual(yield* claims.confirm(lease), "held");

    // Any takeover bumps the attempt and flips the old fencing's answer.
    const retaken = yield* claims.claim(caller("node-b"), input("root", "claim-b"));
    assert.strictEqual(retaken.claim?.attempt, 2);
    assert.strictEqual(yield* claims.confirm(lease), "mismatch");
    assert.strictEqual(
      yield* claims.confirm({ ...lease, attempt: 2, fencing: retaken.claim!.fencing }),
      "held",
    );
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("协调者换人时 confirm 整次拒绝", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    const claimed = yield* claims.claim(caller("node-a"), input("root", "claim-a"));
    yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "other-machine", 0, null);
    const refused = yield* claims
      .confirm({
        repo: "example/one",
        issue: 7,
        taskId: "root",
        attempt: claimed.claim!.attempt,
        fencing: claimed.claim!.fencing,
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused.reason, "not-coordinator");
  }).pipe(Effect.provide(ledgerLayer)),
);

// One subtask `child` of `root`, first claimed by node-a, expired and then
// reassigned by the production redispatch writer to node-b as attempt 2.
const assignChild = Effect.gen(function* () {
  const claims = yield* FleetClaims.FleetClaims;
  const sql = yield* SqlClient.SqlClient;
  yield* claims.claim(caller("node-a"), claimInput("root", "claim-root"));
  yield* claims.claim(caller("node-a"), claimInput("child", "claim-child", "root"));
  yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'child'`;
  const snapshot = (yield* sql<FleetRedispatch.ClaimRow>`
    SELECT repo, issue, task_id, claimed_by, holder_environment, lease_until, attempt,
      fencing, state, parent_task_id, task_status, picked_up
    FROM node_claims WHERE task_id = 'child'
  `)[0]!;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const attempt = yield* FleetRedispatch.writeAssignmentAttempt(
    sql,
    snapshot,
    "node-b",
    DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    DateTime.formatIso(DateTime.makeUnsafe(nowMs + 90_000)),
  );
  assert.strictEqual(attempt, 2);
});

const childRow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly picked_up: number; readonly lease_until: string }>`
    SELECT picked_up, lease_until FROM node_claims WHERE task_id = 'child'
  `)[0]!;
});

const childLease = (attempt: number) => ({
  repo: "example/one",
  issue: 7,
  taskId: "child",
  attempt,
  fencing: String(attempt),
});

const accepting = (...repos: ReadonlyArray<string>) => ({ repos });

type AssignmentState = "P1" | "R" | "P1x" | "completed";

const reach = (state: AssignmentState) =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    yield* assignChild;
    if (state === "R" || state === "completed") {
      const picked = yield* claims.heartbeat("node-b", {
        sequence: 1,
        leases: [childLease(2)],
        accepts: accepting("example/one"),
      });
      assert.strictEqual(picked.results[0]?.outcome, "renewed");
    }
    if (state === "completed") {
      yield* claims.reportStatus(caller("node-b"), statusInput("child", 2, "2", "completed"));
    }
    if (state === "P1x") yield* TestClock.adjust("91 seconds");
  });

interface AssignmentCase {
  readonly name: string;
  readonly state: AssignmentState;
  readonly from: string;
  readonly accepts?: { readonly repos: ReadonlyArray<string> };
  readonly lease?: number;
  readonly outcome?: string;
  readonly assignments: ReadonlyArray<number> | undefined;
  readonly pickedUp: number;
}

const assignmentCases: ReadonlyArray<AssignmentCase> = [
  {
    name: "P1 · 持有者带 accepts、不在 leases：回执带指派",
    state: "P1",
    from: "node-b",
    accepts: accepting("example/one"),
    assignments: [2],
    pickedUp: 0,
  },
  {
    name: "P1 · 声明仓名大小写不同照样算声明过",
    state: "P1",
    from: "node-b",
    accepts: accepting("EXAMPLE/One"),
    assignments: [2],
    pickedUp: 0,
  },
  {
    name: "P1 · 持有者带 accepts、在 leases：续上、置已接手、回执不再带",
    state: "P1",
    from: "node-b",
    accepts: accepting("example/one"),
    lease: 2,
    outcome: "renewed",
    assignments: [],
    pickedUp: 1,
  },
  {
    name: "P1 · 持有者不带 accepts（老版本）、在 leases：续不了，不带指派",
    state: "P1",
    from: "node-b",
    lease: 2,
    outcome: "not-owned",
    assignments: undefined,
    pickedUp: 0,
  },
  {
    name: "P1 · 持有者声明的是别的仓：不带指派",
    state: "P1",
    from: "node-b",
    accepts: accepting("other/repo"),
    assignments: [],
    pickedUp: 0,
  },
  {
    name: "P1 · 持有者声明的是别的仓、在 leases：续不了",
    state: "P1",
    from: "node-b",
    accepts: accepting("other/repo"),
    lease: 2,
    outcome: "not-owned",
    assignments: [],
    pickedUp: 0,
  },
  {
    name: "P1 · 非持有者带 accepts：不带指派",
    state: "P1",
    from: "node-c",
    accepts: accepting("example/one"),
    assignments: [],
    pickedUp: 0,
  },
  {
    name: "P1 · 旧持有者带旧 attempt：taken-over，不改新 attempt 的已接手",
    state: "P1",
    from: "node-a",
    accepts: accepting("example/one"),
    lease: 1,
    outcome: "taken-over",
    assignments: [],
    pickedUp: 0,
  },
  {
    name: "R · 持有者带 accepts、不在 leases：不带",
    state: "R",
    from: "node-b",
    accepts: accepting("example/one"),
    assignments: [],
    pickedUp: 1,
  },
  {
    name: "R · 持有者带 accepts、在 leases：续期，已接手不变",
    state: "R",
    from: "node-b",
    accepts: accepting("example/one"),
    lease: 2,
    outcome: "renewed",
    assignments: [],
    pickedUp: 1,
  },
  {
    name: "R · 旧持有者带旧 attempt：taken-over，不改已接手",
    state: "R",
    from: "node-a",
    accepts: accepting("example/one"),
    lease: 1,
    outcome: "taken-over",
    assignments: [],
    pickedUp: 1,
  },
  {
    name: "P1x · 租约过期后持有者带 accepts：不带",
    state: "P1x",
    from: "node-b",
    accepts: accepting("example/one"),
    assignments: [],
    pickedUp: 0,
  },
  {
    name: "终态 · 已完成：不带",
    state: "completed",
    from: "node-b",
    accepts: accepting("example/one"),
    assignments: [],
    pickedUp: 1,
  },
];

it.effect.each(assignmentCases)("心跳回执的指派：$name", (row) =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    yield* reach(row.state);
    const before = yield* childRow;
    const request = {
      sequence: 9,
      leases: row.lease === undefined ? [] : [childLease(row.lease)],
      ...(row.accepts === undefined ? {} : { accepts: row.accepts }),
    };
    const result = yield* claims.heartbeat(row.from, request);
    assert.strictEqual(result.results[0]?.outcome, row.outcome);
    assert.deepEqual(
      result.assignments?.map((assignment) => assignment.attempt),
      row.assignments,
    );
    const after = yield* childRow;
    assert.strictEqual(after.picked_up, row.pickedUp);
    if (row.outcome !== "renewed") assert.strictEqual(after.lease_until, before.lease_until);
    // Derived from the rows, not queued: a repeated or re-sent receipt answers the same.
    if (row.lease === undefined) {
      const again = yield* claims.heartbeat(row.from, { ...request, sequence: 10 });
      assert.deepEqual(again.assignments, result.assignments);
    }
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("指派带上协调者存的载荷；载荷里的模型读不出时不带载荷", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    yield* assignChild;
    const send = (sequence: number) =>
      claims.heartbeat("node-b", { sequence, leases: [], accepts: accepting("example/one") });
    assert.deepEqual((yield* send(1)).assignments, [
      {
        repo: "example/one",
        issue: 7,
        taskId: "child",
        parentTaskId: "root",
        attempt: 2,
        fencing: "2",
        leaseUntil: "1970-01-01T00:01:30.000Z",
      },
    ]);
    yield* sql`INSERT INTO fleet_task_specs (repo, issue, task_id, parent_task_id, title, message,
      model_selection_json, created_at)
      VALUES ('example/one', 7, 'child', 'root', 'Fix the test', 'Make it green',
        '{"instanceId":"codex","model":"gpt-5.4"}', '1970-01-01T00:00:00.000Z')`;
    assert.deepEqual((yield* send(2)).assignments?.[0]?.spec, {
      title: "Fix the test",
      message: "Make it green",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    });
    yield* sql`UPDATE fleet_task_specs SET model_selection_json = '{"broken"'`;
    const unreadable = (yield* send(3)).assignments;
    assert.strictEqual(unreadable?.length, 1);
    assert.strictEqual(unreadable?.[0]?.spec, undefined);
  }).pipe(Effect.provide(ledgerLayer)),
);

it.effect("心跳存下声明；之后不带 accepts 的心跳把声明清掉", () =>
  Effect.gen(function* () {
    const claims = yield* FleetClaims.FleetClaims;
    const sql = yield* SqlClient.SqlClient;
    const declared = () => sql<{ readonly accepts_json: string | null }>`
      SELECT accepts_json FROM fleet_environment_heartbeats WHERE environment_id = 'node-b'
    `;
    yield* claims.heartbeat("node-b", {
      sequence: 1,
      leases: [],
      accepts: accepting("example/one"),
    });
    assert.deepEqual(yield* declared(), [{ accepts_json: '{"repos":["example/one"]}' }]);
    yield* claims.heartbeat("node-b", { sequence: 2, leases: [] });
    assert.deepEqual(yield* declared(), [{ accepts_json: null }]);
  }).pipe(Effect.provide(ledgerLayer)),
);
