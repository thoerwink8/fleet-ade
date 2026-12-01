import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  EnvironmentId,
  FLEET_SUMMARY_PAGE_SIZE,
  FLEET_SUMMARY_PROGRESS_LIMIT,
  FleetSummaryRow,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeReads from "./nodeReads.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const ledgerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
    yield* sql`
      INSERT OR IGNORE INTO node_claims (
        fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
        state, fencing, attempt, claim_idempotency_key)
      VALUES
        ('coordinator', 'example/one', 7, 'root', 'session-a', 'environment-a', '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-root'),
        ('coordinator', 'example/one', 7, 'other', 'session-a', 'environment-a', '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-other'),
        ('coordinator', 'example/one', 7, 'task-a', 'session-a', 'environment-a', '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-task-a'),
        ('coordinator', 'example/one', 7, 'task-b', 'session-b', 'environment-b', '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-task-b'),
        ('coordinator', 'example/one', 7, 'b-task', 'session-b', 'environment-b', '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-b-task')
    `;
    yield* sql`
      WITH RECURSIVE ids(task_id) AS (
        SELECT 'task-0'
        UNION ALL SELECT 'task-' || (CAST(substr(task_id, 6) AS INTEGER) + 1) FROM ids
        WHERE CAST(substr(task_id, 6) AS INTEGER) BETWEEN 0 AND 999
      )
      INSERT OR IGNORE INTO node_claims (
        fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
        state, fencing, attempt, claim_idempotency_key)
      SELECT 'coordinator', 'example/one', 7, task_id, 'session-a', 'environment-a',
        '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-' || task_id
      FROM ids
    `;
  }),
).pipe(Layer.provideMerge(FleetSummary.layerForTest()), Layer.provideMerge(TestClock.layer()));

const task = (taskId: string, overrides: Record<string, unknown> = {}) => ({
  type: "upsert-task" as const,
  repo: "example/one",
  issue: 7,
  taskId,
  threadId: `thread-${taskId}`,
  title: `Task ${taskId}`,
  sessionRun: "running" as const,
  reason: "working",
  needsYou: false,
  lastProgress: "building",
  ...overrides,
});

const adhoc = (threadId: string, overrides: Record<string, unknown> = {}) => ({
  type: "upsert-adhoc" as const,
  threadId,
  title: `Adhoc ${threadId}`,
  sessionRun: "running" as const,
  reason: "working",
  needsYou: false,
  lastProgress: "waiting",
  ...overrides,
});

const first = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.runCollect(stream.pipe(Stream.take(1))).pipe(Effect.map((events) => events[0]));

const serviceTest = <A, E>(
  effect: Effect.Effect<A, E, FleetSummary.FleetSummary | Scope.Scope | SqlClient.SqlClient>,
) => effect.pipe(Effect.scoped, Effect.provide(ledgerLayer));

it.effect("报告只生成 DTO 摘要，隐藏正文、工具输出和 diff，并映射 phase/截断进度", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const result = yield* summary.report(
        "environment-a",
        task("root", {
          title: "visible title",
          sessionRun: "waiting",
          lastProgress: `  first\nsecond ${"x".repeat(200)} `,
          // These fields deliberately model detail that must never cross the summary DTO.
          body: "secret transcript",
          toolOutput: "secret tool output",
          diff: "secret diff",
        }) as never,
      );
      expect(result.changed).toBe(true);
      const event = yield* first(yield* summary.subscribe({}));
      assert(event?.type === "snapshot");
      const row = event.rows[0];
      assert(row !== undefined);
      expect(row).toMatchObject({
        environmentId: "environment-a",
        repo: "example/one",
        issue: 7,
        taskId: "root",
        phase: "stuck",
      });
      expect(row.lastProgress).toHaveLength(FLEET_SUMMARY_PROGRESS_LIMIT);
      expect(row).not.toHaveProperty("body");
      expect(row).not.toHaveProperty("toolOutput");
      expect(row).not.toHaveProperty("diff");
    }),
  ),
);

it.effect("游标从 R+1 推增量，且无变化不推", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const initial = yield* summary.report("environment-a", task("root"));
      const live = yield* summary.subscribe({ cursor: initial.revision });
      const changed = yield* summary.report(
        "environment-a",
        task("root", { reason: "needs attention", needsYou: true }),
      );
      expect(changed.revision).toBe(initial.revision + 1);
      const event = yield* first(live);
      expect(event?.type).toBe("upsert");
      if (event?.type === "upsert") {
        expect(event.revision).toBe(initial.revision + 1);
        expect(event.row.reason).toBe("needs attention");
      }
      const unchanged = yield* summary.report(
        "environment-a",
        task("root", { reason: "needs attention", needsYou: true }),
      );
      expect(unchanged).toEqual({ revision: changed.revision, changed: false });
    }),
  ),
);

it.effect("任务键和 adhoc 键包含环境身份，删除产生 tombstone", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("root"));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE node_claims SET claimed_by = 'session-b', holder_environment = 'environment-b'
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'root'`;
      yield* summary.report("environment-b", task("root"));
      yield* summary.report("environment-a", adhoc("same-thread"));
      const stream = yield* summary.subscribe({});
      const pages = yield* Stream.runCollect(stream.pipe(Stream.take(1)));
      expect(pages[0]?.type).toBe("snapshot");
      if (pages[0]?.type === "snapshot") {
        expect(pages[0].rows).toHaveLength(3);
        expect(new Set(pages[0].rows.map((row) => row.environmentId))).toEqual(
          new Set(["environment-a", "environment-b"]),
        );
      }
      const cursor = pages[0]?.type === "snapshot" ? pages[0].revision : 0;
      const changes = yield* summary.subscribe({ cursor });
      yield* summary.report("environment-a", {
        type: "delete-task",
        repo: "example/one",
        issue: 7,
        taskId: "root",
      });
      const tombstone = yield* first(changes);
      expect(tombstone).toMatchObject({
        type: "tombstone",
        key: { environmentId: "environment-a", repo: "example/one", issue: 7, taskId: "root" },
      });
    }),
  ),
);
it.effect("双环境订阅汇总四行且更新只推对应行", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("task-a"));
      yield* summary.report("environment-a", adhoc("adhoc-a"));
      yield* summary.report("environment-b", task("task-b"));
      yield* summary.report("environment-b", adhoc("adhoc-b"));

      const snapshot = yield* first(yield* summary.subscribe({}));
      assert(snapshot?.type === "snapshot");
      expect(snapshot.rows).toHaveLength(4);
      expect(new Set(snapshot.rows.map((row) => row.environmentId))).toEqual(
        new Set(["environment-a", "environment-b"]),
      );

      const live = yield* summary.subscribe({ cursor: snapshot.revision });
      yield* summary.report(
        "environment-b",
        adhoc("adhoc-b", { reason: "needs attention", needsYou: true }),
      );
      const change = yield* first(live);
      expect(change).toMatchObject({
        type: "upsert",
        row: { environmentId: "environment-b", threadId: "adhoc-b", reason: "needs attention" },
      });
    }),
  ),
);
it.effect("合并行移动到队尾保持 revision 顺序", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("root"));
      yield* summary.report("environment-a", adhoc("other"));
      const live = yield* summary.subscribe({ cursor: 2 });
      yield* summary.report("environment-a", task("root", { reason: "first" }));
      yield* summary.report("environment-a", adhoc("other", { reason: "second" }));
      yield* summary.report("environment-a", task("root", { reason: "third" }));
      const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
      expect(events.map((event) => event.type)).toEqual(["upsert", "upsert"]);
      if (events[0]?.type === "upsert" && events[1]?.type === "upsert") {
        expect(events[0].revision).toBe(4);
        expect(events[1].revision).toBe(5);
      }
    }),
  ),
);

it.effect("快照分页每页不超过 200 行，并携带同一 revision", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      for (let index = 0; index < FLEET_SUMMARY_PAGE_SIZE + 1; index++) {
        yield* summary.report("environment-a", task(`task-${index}`));
      }
      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(2)));
      expect(pages).toHaveLength(2);
      expect(pages[0]?.type).toBe("snapshot");
      expect(pages[1]?.type).toBe("snapshot");
      if (pages[0]?.type === "snapshot" && pages[1]?.type === "snapshot") {
        expect(pages[0].rows).toHaveLength(FLEET_SUMMARY_PAGE_SIZE);
        expect(pages[1].rows).toHaveLength(1);
        expect(pages[0].revision).toBe(pages[1].revision);
        expect(pages[0].pageCount).toBe(2);
      }
    }),
  ),
);

it.effect("未来和过期游标返回 resync，缺口也拒绝静默跳过", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const firstWrite = yield* summary.report("environment-a", adhoc("first"));
      const future = yield* first(yield* summary.subscribe({ cursor: firstWrite.revision + 1 }));
      expect(future).toEqual({ type: "resync", reason: "gap" });
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", adhoc("gap-one"));
      yield* summary.report("environment-a", adhoc("gap-two"));
      yield* sql`DELETE FROM fleet_summary_changes WHERE revision = 2`;
      const gap = yield* first(yield* summary.subscribe({ cursor: 1 }));
      expect(gap).toEqual({ type: "resync", reason: "gap" });
      for (let index = 0; index < 1001; index++) {
        yield* summary.report("environment-a", adhoc(`thread-${index}`));
      }
      const expired = yield* first(yield* summary.subscribe({ cursor: 0 }));
      expect(expired).toEqual({ type: "resync", reason: "expired" });
    }),
  ),
);

it.effect("重放缺少末尾 revision 时返回 resync", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      const initial = yield* summary.report("environment-a", adhoc("initial"));
      const middle = yield* summary.report("environment-a", adhoc("middle"));
      const latest = yield* summary.report("environment-a", adhoc("latest"));
      yield* sql`DELETE FROM fleet_summary_changes WHERE revision = ${latest.revision}`;
      expect(yield* first(yield* summary.subscribe({ cursor: initial.revision }))).toEqual({
        type: "resync",
        reason: "gap",
      });
      // Empty replay is also a missing suffix, not a valid live-only subscription.
      expect(yield* first(yield* summary.subscribe({ cursor: middle.revision }))).toEqual({
        type: "resync",
        reason: "gap",
      });
    }),
  ),
);

it.effect("重建同一 filename 后 revision 不回退", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-test-" });
      const filename = path.join(directory, "ledger.sqlite");
      const firstContext = yield* FleetSummary.layerForTest(filename).pipe(Layer.build);
      const firstSummary = Context.get(firstContext, FleetSummary.FleetSummary);
      const sql = Context.get(firstContext, SqlClient.SqlClient);
      yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
      const write = yield* firstSummary.report("environment-a", adhoc("root"));
      const secondContext = yield* FleetSummary.layerForTest(filename).pipe(Layer.build);
      const secondSummary = Context.get(secondContext, FleetSummary.FleetSummary);
      const second = yield* secondSummary.report("environment-a", adhoc("other"));
      expect(second.revision).toBeGreaterThan(write.revision);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("旧摘要迁移清除所有集外环境并发 tombstone，保留本机与已链接环境且仅执行一次", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-migration-" });
      const filename = path.join(directory, "ledger.sqlite");
      const db = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
      const sql = Context.get(db, SqlClient.SqlClient);
      const mainDb = yield* NodeSqliteClient.layer({ filename: ":memory:" }).pipe(Layer.build);
      const mainSql = Context.get(mainDb, SqlClient.SqlClient);
      yield* mainSql`CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY)`;
      yield* mainSql`INSERT INTO peer_environment_links VALUES ('linked-environment')`;
      yield* NodeReads.migrate.pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* sql`CREATE TABLE fleet_summary_migrations (name TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO fleet_summary_migrations VALUES ('remove-session-keyed-rows-v1')`;
      for (const environmentId of [
        "old-session",
        "deleted-session",
        "local-environment",
        "linked-environment",
      ]) {
        const rowId = `adhoc\n${environmentId}\nthread-1`;
        yield* sql`INSERT INTO fleet_summary_rows (
          row_id, environment_id, kind, thread_id, title, phase, reason, needs_you,
          last_progress, updated_at, revision
        ) VALUES (${rowId}, ${environmentId}, 'adhoc', 'thread-1', 'Title', 'working',
          'working', 0, 'progress', '2026-11-19T00:00:00.000Z', 1)`;
      }
      yield* sql`UPDATE fleet_summary_meta SET revision = 1 WHERE id = 1`;
      const keep = FleetSummary.keepEnvironments.pipe(
        Effect.provideService(SqlClient.SqlClient, mainSql),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("local-environment")),
        }),
      );
      const context = yield* FleetSummary.layerForTest(filename, keep).pipe(Layer.build);
      const summary = Context.get(context, FleetSummary.FleetSummary);
      const events = yield* summary
        .subscribe({ cursor: 1 })
        .pipe(Effect.flatMap((stream) => Stream.runCollect(stream.pipe(Stream.take(2)))));
      expect(events).toEqual([
        {
          type: "tombstone",
          revision: 2,
          key: { environmentId: "deleted-session", threadId: "thread-1" },
        },
        {
          type: "tombstone",
          revision: 3,
          key: { environmentId: "old-session", threadId: "thread-1" },
        },
      ]);
      expect(
        yield* sql`SELECT environment_id FROM fleet_summary_rows ORDER BY environment_id`,
      ).toEqual([
        { environment_id: "linked-environment" },
        { environment_id: "local-environment" },
      ]);
      // A later row with a matching ID must not trigger a second migration.
      yield* summary.report("old-session", adhoc("new-thread"));
      const restarted = yield* FleetSummary.layerForTest(filename, keep).pipe(Layer.build);
      const restartedSummary = Context.get(restarted, FleetSummary.FleetSummary);
      const snapshot = yield* restartedSummary.subscribe({}).pipe(Effect.flatMap(first));
      expect(snapshot?.type).toBe("snapshot");
      if (snapshot?.type === "snapshot") {
        expect(snapshot.rows.map((row) => row.environmentId).sort()).toEqual([
          "linked-environment",
          "local-environment",
          "old-session",
        ]);
      }
      expect(yield* sql`SELECT revision FROM fleet_summary_meta`).toEqual([{ revision: 4 }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("旧摘要迁移失败时删除、tombstone 和标记一起回滚，可重试", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-rollback-" });
      const filename = path.join(directory, "ledger.sqlite");
      const db = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
      const sql = Context.get(db, SqlClient.SqlClient);
      yield* NodeReads.migrate.pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* sql`INSERT INTO fleet_summary_rows (
        row_id, environment_id, kind, thread_id, title, phase, reason, needs_you,
        last_progress, updated_at, revision
      ) VALUES ('adhoc' || char(10) || 'old-session' || char(10) || 'thread-1',
        'old-session', 'adhoc', 'thread-1', 'Title', 'working', 'working', 0,
        'progress', '2026-11-19T00:00:00.000Z', 1)`;
      yield* sql`UPDATE fleet_summary_meta SET revision = 1 WHERE id = 1`;
      yield* sql`CREATE TRIGGER reject_tombstone BEFORE INSERT ON fleet_summary_changes
        BEGIN SELECT RAISE(ABORT, 'test failure'); END`;
      const keep = Effect.succeed(new Set<string>());
      const failed = yield* Layer.build(FleetSummary.layerForTest(filename, keep)).pipe(
        Effect.flip,
      );
      expect(failed).toBeDefined();
      expect(yield* sql`SELECT environment_id FROM fleet_summary_rows`).toEqual([
        { environment_id: "old-session" },
      ]);
      expect(yield* sql`SELECT revision FROM fleet_summary_meta`).toEqual([{ revision: 1 }]);
      expect(yield* sql`SELECT revision FROM fleet_summary_changes`).toEqual([]);
      yield* sql`DROP TRIGGER reject_tombstone`;
      yield* Layer.build(FleetSummary.layerForTest(filename, keep));
      expect(yield* sql`SELECT environment_id FROM fleet_summary_rows`).toEqual([]);
      expect(yield* sql`SELECT revision FROM fleet_summary_changes`).toEqual([{ revision: 2 }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("订阅返回后延迟消费仍限制队列，溢出返回 resync 且不丢 tombstone", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const initial = yield* summary.report("environment-a", task("root"));
      const live = yield* summary.subscribe({ cursor: initial.revision });
      for (let index = 0; index < 200; index++) {
        yield* summary.report("environment-a", adhoc(`row-${index}`));
      }
      yield* summary.report("environment-a", {
        type: "delete-task",
        repo: "example/one",
        issue: 7,
        taskId: "root",
      });
      const events = yield* Stream.runCollect(live);
      expect(events).toEqual([{ type: "resync", reason: "gap" }]);
      const snapshot = yield* first(yield* summary.subscribe({}));
      assert(snapshot?.type === "snapshot");
      expect(snapshot.rows).toHaveLength(200);
      expect(snapshot.rows.some((row) => row.taskId === "root")).toBe(false);
    }),
  ),
);

it.effect("慢消费者同一行最终收到最后变化", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const initial = yield* summary.report("environment-a", task("root"));
      const stream = yield* summary.subscribe({ cursor: initial.revision });
      let latest = initial.revision;
      for (let index = 0; index < 220; index++) {
        latest = (yield* summary.report(
          "environment-a",
          task("root", { reason: `change-${index}` }),
        )).revision;
      }
      const final = yield* Stream.runCollect(
        stream.pipe(
          Stream.filter((event) => event.type === "upsert" && event.revision === latest),
          Stream.take(1),
        ),
      );
      const last = final[0];
      expect(last?.type).toBe("upsert");
      if (last?.type === "upsert") {
        expect(last.revision).toBe(latest);
        expect(last.row.reason).toBe("change-219");
      }
    }),
  ),
);

it.effect("任务行随租约状态转 stale，租约恢复后自动清除", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-stale-" });
      const context = yield* FleetSummary.layerForTest(path.join(directory, "ledger.sqlite")).pipe(
        Layer.build,
      );
      const summary = Context.get(context, FleetSummary.FleetSummary);
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
      const holdLease = (taskId: string, until = "2999-01-01T00:00:00.000Z") =>
        sql`INSERT INTO node_claims (repo, issue, task_id, claimed_by, holder_environment, lease_until, state, attempt)
          VALUES ('example/one', 7, ${taskId}, 'session-a', 'environment-a', ${until}, 'running', 1)
          ON CONFLICT(repo, issue, task_id) DO UPDATE SET
            holder_environment = excluded.holder_environment, lease_until = excluded.lease_until,
            state = excluded.state`;
      const snapshot = Effect.gen(function* () {
        const event = yield* first(yield* summary.subscribe({}));
        if (event?.type !== "snapshot") throw new Error("Expected summary snapshot");
        return event.rows;
      });
      yield* holdLease("root");
      yield* holdLease("other");
      yield* summary.report("environment-a", task("root", { sessionRun: "waiting" }));
      yield* summary.report("environment-a", task("other"));
      yield* summary.report("environment-a", adhoc("adhoc-a"));
      yield* summary.report("environment-b", adhoc("adhoc-b"));

      // One expired task must not be hidden by another live lease in the same environment.
      yield* holdLease("root", "1970-01-01T00:00:00.000Z");
      yield* summary.sweepStale;
      const stale = yield* snapshot;
      expect(stale.find((row) => row.taskId === "root")).toMatchObject({
        phase: "stuck",
        reason: "working",
        stale: true,
        staleReason: "lease lost",
      });
      expect(stale.find((row) => row.taskId === "other")).toMatchObject({ stale: false });
      expect(stale.find((row) => row.threadId === "adhoc-a")).toMatchObject({ stale: false });
      expect(stale.find((row) => row.threadId === "adhoc-b")).toMatchObject({ stale: false });

      yield* holdLease("root");
      yield* summary.sweepStale;
      const recovered = (yield* snapshot).find((row) => row.taskId === "root");
      expect(recovered).toMatchObject({ phase: "stuck", reason: "working", stale: false });
      expect(recovered?.staleReason).toBeUndefined();

      // A successful report with a recovered exact lease also clears stale immediately.
      yield* holdLease("root", "1970-01-01T00:00:00.000Z");
      yield* summary.sweepStale;
      yield* holdLease("root");
      const report = yield* summary.report(
        "environment-a",
        task("root", { sessionRun: "waiting" }),
      );
      expect(report.changed).toBe(true);
      const reported = (yield* snapshot).find((row) => row.taskId === "root");
      expect(reported).toMatchObject({ phase: "stuck", reason: "working", stale: false });
      expect(reported?.staleReason).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
it.effect("任务上报要求调用方持有该任务租约", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
      yield* sql`UPDATE node_claims SET claimed_by = 'session-b', holder_environment = 'environment-b' WHERE repo = 'example/one' AND issue = 7 AND task_id = 'root'`;
      const error = yield* summary.report("environment-a", task("root")).pipe(Effect.flip);
      expect(error.reason).toBe("lease-required");
    }),
  ),
);

it.effect("重试到顶的子任务就算终态行也标出来，不再自动重派", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-cap-" });
      const context = yield* FleetSummary.layerForTest(path.join(directory, "ledger.sqlite")).pipe(
        Layer.build,
      );
      const summary = Context.get(context, FleetSummary.FleetSummary);
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;

      // The cap mark is redispatch-loop memory, written wholesale every round:
      // the sweep renders exactly that set, nothing derived from SQL shape.
      yield* summary.setRedispatchCapped([
        { repo: "example/one", issue: 7, taskId: "capped-child" },
      ]);
      yield* sql`INSERT INTO node_claims (
        repo, issue, task_id, claimed_by, holder_environment, lease_until, state, attempt,
        parent_task_id, task_status
      ) VALUES ('example/one', 7, 'capped-child', 'session-a', 'environment-a',
        '1970-01-01T00:00:00.000Z', 'released', 3, 'root', 'failed'),
        ('example/one', 7, 'retryable-child', 'session-a', 'environment-a',
        '1970-01-01T00:00:00.000Z', 'released', 2, 'root', 'failed')`;
      yield* sql`INSERT INTO fleet_summary_rows (
        row_id, environment_id, kind, repo, issue, task_id, thread_id, title, phase, reason,
        needs_you, last_progress, updated_at, revision
      ) VALUES
        ('task\nenvironment-a\nexample/one\n7\ncapped-child', 'environment-a', 'task',
          'example/one', 7, 'capped-child', 'thread-capped', 'Capped', 'done', 'working',
          0, 'failed', '2026-11-19T00:00:00.000Z', 1),
        ('task\nenvironment-a\nexample/one\n7\nretryable-child', 'environment-a', 'task',
          'example/one', 7, 'retryable-child', 'thread-retry', 'Retryable', 'done', 'working',
          0, 'failed', '2026-11-19T00:00:00.000Z', 1)`;
      yield* sql`UPDATE fleet_summary_meta SET revision = 1 WHERE id = 1`;

      yield* summary.sweepStale;
      const event = yield* first(yield* summary.subscribe({}));
      if (event?.type !== "snapshot") throw new Error("Expected summary snapshot");
      expect(event.rows.find((row) => row.taskId === "capped-child")).toMatchObject({
        stale: true,
        staleReason: "redispatch cap reached",
      });
      const retryable = event.rows.find((row) => row.taskId === "retryable-child");
      expect(retryable?.stale ?? false).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("清理只删除超过保留期的终态行并推送一次 tombstone", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", adhoc("old", { sessionRun: "completed" }));
      yield* summary.report("environment-a", adhoc("active"));
      // A task row carrying the durable cap mark: it reads done and ages the
      // same, but deleting it would erase the only record the task died at the
      // retry cap, so cleanup must pass it by no matter how old it gets.
      yield* sql`INSERT INTO fleet_summary_rows (
        row_id, environment_id, kind, repo, issue, task_id, thread_id, title, phase, reason,
        needs_you, last_progress, stale, stale_reason, updated_at, revision
      ) VALUES ('task\nenvironment-a\nexample/one\n7\ncapped-old', 'environment-a', 'task',
        'example/one', 7, 'capped-old', 'thread-capped-old', 'Capped old', 'done', 'working',
        0, 'failed', 1, 'redispatch cap reached', '1969-01-01T00:00:00.000Z', 1)`;
      yield* TestClock.adjust("24 hours");
      yield* summary.report("environment-a", adhoc("recent", { sessionRun: "failed" }));
      const stream = yield* summary.subscribe({});
      const snapshot = yield* first(stream);
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const changes = yield* summary.subscribe({ cursor: snapshot.revision });
      yield* summary.cleanupDone;
      const deletion = yield* first(changes);
      expect(deletion).toMatchObject({ type: "tombstone", key: { threadId: "old" } });
      yield* summary.cleanupDone;
      const after = yield* first(yield* summary.subscribe({}));
      if (after?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(after.rows.map((row) => row.threadId).sort()).toEqual([
        "active",
        "recent",
        "thread-capped-old",
      ]);
      expect(after.revision).toBe(snapshot.revision + 1);
    }),
  ),
);

it.effect("按心跳识别掉线并恢复，不覆盖已完成和其他原因", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", adhoc("a"));
      yield* summary.report("environment-b", adhoc("b"));
      yield* summary.report("environment-a", adhoc("done", { sessionRun: "failed" }));
      yield* summary.report("environment-a", adhoc("other"));
      yield* sql`UPDATE fleet_summary_rows SET stale = 1, stale_reason = 'other' WHERE thread_id = 'other'`;
      yield* sql`INSERT INTO fleet_environment_heartbeats (environment_id, last_seen) VALUES ('environment-a', '1970-01-01T00:00:00.000Z'), ('environment-b', '1970-01-01T00:01:00.000Z')`;
      yield* TestClock.adjust("100 seconds");
      yield* summary.sweepStale;
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.threadId === "a")).toMatchObject({
        stale: true,
        staleReason: "environment offline",
      });
      expect(snapshot.rows.find((row) => row.threadId === "b")).toMatchObject({ stale: false });
      expect(snapshot.rows.find((row) => row.threadId === "done")).toMatchObject({
        stale: false,
        phase: "done",
      });
      expect(snapshot.rows.find((row) => row.threadId === "other")).toMatchObject({
        stale: true,
        staleReason: "other",
      });
      yield* sql`UPDATE fleet_environment_heartbeats SET last_seen = '1970-01-01T00:01:40.000Z' WHERE environment_id = 'environment-a'`;
      yield* summary.report("environment-a", adhoc("other", { title: "Changed" }));
      yield* summary.sweepStale;
      const recovered = yield* first(yield* summary.subscribe({}));
      if (recovered?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(recovered.rows.find((row) => row.threadId === "a")).toMatchObject({ stale: false });
      expect(recovered.rows.find((row) => row.threadId === "other")).toMatchObject({
        stale: true,
        staleReason: "other",
      });
    }),
  ),
);

it.effect("首次终态在释放后须匹配环境、attempt 和 fencing", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE node_claims SET state = 'released' WHERE task_id = 'root'`;
      for (const [environment, credentials] of [
        ["environment-a", {}],
        ["environment-a", { attempt: 1 }],
        ["environment-a", { fencing: "1" }],
        ["environment-a", { attempt: 2, fencing: "1" }],
        ["environment-a", { attempt: 1, fencing: "wrong" }],
        ["environment-b", { attempt: 1, fencing: "1" }],
      ] as const) {
        const error = yield* summary
          .report(environment, task("root", { sessionRun: "completed", ...credentials }))
          .pipe(Effect.flip);
        expect(error.reason).toBe("lease-required");
      }
      const nonterminal = yield* summary
        .report("environment-a", task("root", { attempt: 1, fencing: "1" }))
        .pipe(Effect.flip);
      expect(nonterminal.reason).toBe("lease-required");
      const result = yield* summary.report(
        "environment-a",
        task("root", { sessionRun: "completed", attempt: 1, fencing: "1" }),
      );
      expect(result.changed).toBe(true);
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows).toMatchObject([{ taskId: "root", phase: "done" }]);
    }),
  ),
);

it.effect("首次终态不能凭已过期但未释放的租约上报", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'root'`;
      const error = yield* summary
        .report(
          "environment-a",
          task("root", { sessionRun: "completed", attempt: 1, fencing: "1" }),
        )
        .pipe(Effect.flip);
      expect(error.reason).toBe("lease-required");
    }),
  ),
);

it.effect("释放或过期后同线程终态仍可上报，失败不被吞", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", task("root"));
      yield* sql`UPDATE node_claims SET state = 'released' WHERE task_id = 'root'`;
      yield* summary.report(
        "environment-a",
        task("root", { sessionRun: "failed", reason: "failed" }),
      );
      const duplicate = yield* summary.report(
        "environment-a",
        task("root", { sessionRun: "failed", reason: "failed" }),
      );
      expect(duplicate.changed).toBe(false);
      yield* summary.report("environment-a", task("other"));
      yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'other'`;
      yield* summary.report("environment-a", task("other", { sessionRun: "completed" }));
      yield* summary.sweepStale;
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "root")).toMatchObject({
        phase: "done",
        reason: "failed",
        stale: false,
      });
      expect(snapshot.rows.find((row) => row.taskId === "other")).toMatchObject({
        phase: "done",
        stale: false,
      });
    }),
  ),
);

it.effect("已标 lease lost 后同一线程仍可上报终态", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", task("root"));
      yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'root'`;
      yield* summary.sweepStale;
      const marked = yield* summary.report(
        "environment-a",
        task("root", { sessionRun: "failed", reason: "failed" }),
      );
      expect(marked.changed).toBe(true);
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "root")).toMatchObject({
        phase: "done",
        reason: "failed",
        stale: false,
      });
    }),
  ),
);

it.effect("同键重领后旧线程删除不影响新摘要行", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("root", { attempt: 1, fencing: "1" }));
      const stream = yield* summary.subscribe({});
      const snapshot = yield* first(stream);
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const removed = yield* summary.report("environment-a", {
        type: "delete-task",
        repo: "EXAMPLE/ONE",
        issue: 7,
        taskId: "root",
        threadId: "new-thread",
      });
      expect(removed.changed).toBe(false);
      const after = yield* first(yield* summary.subscribe({}));
      if (after?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(after.rows).toHaveLength(1);
      expect(after.rows[0]?.threadId).toBe("thread-root");
    }),
  ),
);

it.effect("同一机器重新领单后旧租约不能覆盖新线程", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", task("root", { attempt: 1, fencing: "1" }));
      yield* sql`UPDATE node_claims SET attempt = 2, fencing = '2' WHERE task_id = 'root'`;
      const error = yield* summary
        .report("environment-a", task("root", { attempt: 1, fencing: "1", sessionRun: "failed" }))
        .pipe(Effect.flip);
      expect(error.reason).toBe("lease-required");
      const fencingOnly = yield* summary.report(
        "environment-a",
        task("root", { fencing: "2", threadId: "new-thread" }),
      );
      expect(fencingOnly.changed).toBe(true);
      for (const credentials of [{ fencing: "1" }, { attempt: 1, fencing: "2" }]) {
        const rejected = yield* summary
          .report("environment-a", task("root", { ...credentials, threadId: "old-thread" }))
          .pipe(Effect.flip);
        expect(rejected.reason).toBe("lease-required");
      }
      const legacy = yield* summary.report("environment-a", task("root", { threadId: "legacy" }));
      expect(legacy.changed).toBe(true);
      const attemptOnly = yield* summary.report(
        "environment-a",
        task("root", { attempt: 2, threadId: "new-thread" }),
      );
      expect(attemptOnly.changed).toBe(true);
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows[0]?.threadId).toBe("new-thread");
    }),
  ),
);

it.effect("摘要行持久化并推送分支与提交号，变更时递增 revision", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const initial = yield* summary.report(
        "environment-a",
        adhoc("git-thread", { branch: "local/118-fleet-row", commit: "1111111" }),
      );
      expect(initial.changed).toBe(true);
      const snapshot = yield* first(yield* summary.subscribe({}));
      assert(snapshot?.type === "snapshot");
      expect(snapshot.rows[0]).toMatchObject({
        threadId: "git-thread",
        branch: "local/118-fleet-row",
        commit: "1111111",
      });

      const live = yield* summary.subscribe({ cursor: initial.revision });
      const updated = yield* summary.report(
        "environment-a",
        adhoc("git-thread", { branch: "local/118-fleet-row", commit: "2222222" }),
      );
      expect(updated.changed).toBe(true);
      expect(updated.revision).toBe(initial.revision + 1);
      const event = yield* first(live);
      assert(event?.type === "upsert");
      expect(event.row).toMatchObject({
        threadId: "git-thread",
        branch: "local/118-fleet-row",
        commit: "2222222",
      });
    }),
  ),
);

const storedAttempt = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly attempt: number | null }>`
      SELECT attempt FROM fleet_summary_rows WHERE task_id = ${taskId}`;
    return rows[0]?.attempt;
  });

it.effect("上报的 attempt 和租约行一致时存下 attempt，has_lease 为真不标丢失", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("task-a", { attempt: 1 }));
      expect(yield* storedAttempt("task-a")).toBe(1);
      yield* summary.sweepStale;
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "task-a")).toMatchObject({ stale: false });
    }),
  ),
);

it.effect("上报的 attempt 比租约行旧时，这一行发墓碑", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", task("task-a", { attempt: 1 }));
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const changes = yield* summary.subscribe({ cursor: snapshot.revision });
      yield* sql`UPDATE node_claims SET attempt = 2 WHERE task_id = 'task-a'`;
      yield* summary.sweepStale;
      expect(yield* first(changes)).toMatchObject({
        type: "tombstone",
        key: { environmentId: "environment-a", repo: "example/one", issue: 7, taskId: "task-a" },
      });
      expect(yield* storedAttempt("task-a")).toBeUndefined();
    }),
  ),
);

it.effect("上报的 attempt 比租约行新时 has_lease 为假，标 lease lost 但不发墓碑", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE node_claims SET attempt = 2 WHERE task_id = 'task-a'`;
      yield* summary.report("environment-a", task("task-a", { attempt: 2 }));
      yield* sql`UPDATE node_claims SET attempt = 1 WHERE task_id = 'task-a'`;
      yield* summary.sweepStale;
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "task-a")).toMatchObject({
        stale: true,
        staleReason: "lease lost",
      });
    }),
  ),
);

it.effect("行里 attempt 为空（老上报方）按匹配算，不标丢失也不发墓碑", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* summary.report("environment-a", task("task-a"));
      expect(yield* storedAttempt("task-a")).toBeNull();
      yield* sql`UPDATE node_claims SET attempt = 5 WHERE task_id = 'task-a'`;
      yield* summary.sweepStale;
      const snapshot = yield* first(yield* summary.subscribe({}));
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "task-a")).toMatchObject({ stale: false });
    }),
  ),
);

it.effect("旧库没有 attempt 列：迁移后补列，旧行照常读，新上报照常写", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-summary-attempt-" });
      const filename = path.join(directory, "ledger.sqlite");
      const db = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
      const oldSql = Context.get(db, SqlClient.SqlClient);
      yield* oldSql`CREATE TABLE fleet_summary_rows (
        row_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, kind TEXT NOT NULL, repo TEXT,
        issue INTEGER, task_id TEXT, thread_id TEXT NOT NULL, title TEXT NOT NULL,
        phase TEXT NOT NULL, reason TEXT NOT NULL, needs_you INTEGER NOT NULL,
        last_progress TEXT NOT NULL, branch TEXT, commit_sha TEXT, updated_at TEXT NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0, stale_reason TEXT, revision INTEGER NOT NULL)`;
      yield* oldSql`INSERT INTO fleet_summary_rows (
        row_id, environment_id, kind, repo, issue, task_id, thread_id, title, phase, reason,
        needs_you, last_progress, updated_at, revision
      ) VALUES ('task\nenvironment-a\nexample/one\n7\nold-row', 'environment-a', 'task',
        'example/one', 7, 'old-row', 'thread-old', 'Old', 'working', 'working', 0, 'p',
        '2999-01-01T00:00:00.000Z', 1)`;
      const context = yield* FleetSummary.layerForTest(
        filename,
        Effect.succeed(new Set(["environment-a"])),
      ).pipe(Layer.build);
      const summary = Context.get(context, FleetSummary.FleetSummary);
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
      yield* sql`INSERT INTO node_claims (repo, issue, task_id, claimed_by, holder_environment, lease_until, state, attempt)
        VALUES ('example/one', 7, 'old-row', 's', 'environment-a', '2999-01-01T00:00:00.000Z', 'running', 3),
          ('example/one', 7, 'new-row', 's', 'environment-a', '2999-01-01T00:00:00.000Z', 'running', 1)`;
      yield* summary.report("environment-a", task("new-row", { attempt: 1 }));
      yield* summary.sweepStale;
      const rows = yield* sql<{ readonly task_id: string; readonly attempt: number | null }>`
        SELECT task_id, attempt FROM fleet_summary_rows ORDER BY task_id`;
      expect(rows).toEqual([
        { task_id: "new-row", attempt: 1 },
        { task_id: "old-row", attempt: null },
      ]);
      const snapshot = yield* first(
        yield* Context.get(context, FleetSummary.FleetSummary).subscribe({}),
      );
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      expect(snapshot.rows.find((row) => row.taskId === "old-row")).toMatchObject({ stale: false });
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

const snapshotRows = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.gen(function* () {
    const snapshot = yield* first(yield* summary.subscribe({}));
    if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
    return snapshot.rows;
  });

const claimSubtask = (
  sql: SqlClient.SqlClient,
  taskId: string,
  fields: { readonly holder: string; readonly attempt: number; readonly pickedUp: number },
) =>
  sql`INSERT INTO node_claims (
      fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
      state, fencing, attempt, parent_task_id, task_status, picked_up)
    VALUES ('coordinator', 'example/one', 7, ${taskId}, 'redispatch', ${fields.holder},
      '2999-01-01T00:00:00.000Z', 'fleet', 'running', ${String(fields.attempt)}, ${fields.attempt},
      'root', 'working', ${fields.pickedUp})`;

const countRows = (sql: SqlClient.SqlClient) =>
  sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM fleet_summary_rows`.pipe(
    Effect.map((rows) => rows[0]?.n),
  );

it.effect("子任务行读出来带 attempt、taskStatus、parentTaskId", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* claimSubtask(sql, "child-a", { holder: "environment-a", attempt: 2, pickedUp: 1 });
      yield* summary.report("environment-a", task("child-a", { attempt: 2 }));
      const rows = yield* snapshotRows(summary);
      expect(rows.find((row) => row.taskId === "child-a")).toMatchObject({
        attempt: 2,
        taskStatus: "working",
        parentTaskId: "root",
      });
    }),
  ),
);

it.effect("重派后新持有者还没上报：读出合成行，库里不多出一行", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* claimSubtask(sql, "child-b", { holder: "environment-b", attempt: 1, pickedUp: 1 });
      yield* summary.report("environment-b", task("child-b", { attempt: 1 }));
      yield* sql`UPDATE node_claims SET holder_environment = 'environment-a', attempt = 2,
        fencing = '2', picked_up = 0 WHERE task_id = 'child-b'`;
      const before = yield* countRows(sql);
      const rows = yield* snapshotRows(summary);
      expect(rows.filter((row) => row.taskId === "child-b")).toMatchObject([
        {
          environmentId: "environment-a",
          repo: "example/one",
          issue: 7,
          taskId: "child-b",
          phase: "working",
          attempt: 2,
          taskStatus: "working",
          parentTaskId: "root",
        },
      ]);
      expect(yield* countRows(sql)).toBe(before);
    }),
  ),
);

it.effect("新持有者上报后合成行消失，换成真实行，不出现两行", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* claimSubtask(sql, "child-c", { holder: "environment-b", attempt: 1, pickedUp: 1 });
      yield* summary.report("environment-b", task("child-c", { attempt: 1 }));
      yield* sql`UPDATE node_claims SET holder_environment = 'environment-a', attempt = 2,
        fencing = '2', picked_up = 0 WHERE task_id = 'child-c'`;
      yield* sql`UPDATE node_claims SET picked_up = 1 WHERE task_id = 'child-c'`;
      yield* summary.report(
        "environment-a",
        task("child-c", { attempt: 2, fencing: "2", threadId: "real-thread" }),
      );
      const rows = (yield* snapshotRows(summary)).filter((row) => row.taskId === "child-c");
      expect(rows).toMatchObject([
        { environmentId: "environment-a", threadId: "real-thread", attempt: 2 },
      ]);
    }),
  ),
);

it.effect("根活行读出来照旧，三个新字段为空", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      yield* summary.report("environment-a", task("root"));
      const rows = yield* snapshotRows(summary);
      const root = rows.find((row) => row.taskId === "root");
      assert(root !== undefined);
      expect(root.attempt).toBeUndefined();
      expect(root.taskStatus).toBeUndefined();
      expect(root.parentTaskId).toBeUndefined();
      expect(rows.filter((row) => row.threadId === undefined)).toEqual([]);
    }),
  ),
);

const revisionOf = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.gen(function* () {
    const snapshot = yield* first(yield* summary.subscribe({}));
    if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
    return snapshot.revision;
  });

const changesAfter = (sql: SqlClient.SqlClient, revision: number) =>
  sql<{ readonly n: number }>`
    SELECT COUNT(*) AS n FROM fleet_summary_changes WHERE revision > ${revision}
  `.pipe(Effect.map((rows) => rows[0]?.n));

it.effect("announce 所在事务回滚：订阅方收不到，变更行和 revision 都回到原样", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* claimSubtask(sql, "child-r", { holder: "environment-a", attempt: 2, pickedUp: 0 });
      const before = yield* revisionOf(summary);
      const live = yield* summary.subscribe({ cursor: before });

      const failure = yield* summary
        .withPublishLock(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* summary.announceAssignedRow(sql, {
                repo: "example/one",
                issue: 7,
                taskId: "child-r",
              });
              // The change is really written inside the transaction before it fails.
              assert.strictEqual(yield* changesAfter(sql, before), 1);
              return yield* Effect.fail("rolled back" as const);
            }),
          ),
        )
        .pipe(Effect.flip);
      assert.strictEqual(failure, "rolled back");

      assert.strictEqual(yield* changesAfter(sql, before), 0);
      assert.strictEqual(yield* revisionOf(summary), before);
      // The next real change is the first thing the subscriber sees: nothing was
      // published for the rolled-back one.
      yield* summary.report("environment-a", adhoc("after-rollback"));
      const event = yield* first(live);
      assert(event?.type === "upsert");
      assert.strictEqual(event.row.threadId, "after-rollback");
      assert.strictEqual(event.row.taskId, undefined);
      assert.strictEqual(event.revision, before + 1);
    }),
  ),
);

const decodeRow = Schema.decodeUnknownEffect(FleetSummaryRow);

it.effect("创建时没电脑接的子任务（attempt 0）读出合成行：等空位，attempt 不上线", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      // What FleetTasks.create writes when nobody can take the work: the
      // redispatch holder, no machine, the epoch lease, attempt 0.
      yield* sql`INSERT INTO node_claims (
          fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
          state, fencing, attempt, parent_task_id, task_status, picked_up)
        VALUES ('coordinator', 'example/one', 7, 'child-wait', 'redispatch', NULL,
          '1970-01-01T00:00:00.000Z', 'fleet', 'released', '0', 0, 'root', 'working', 0)`;
      yield* sql`INSERT INTO fleet_task_specs (repo, issue, task_id, parent_task_id, title, message, created_at)
        VALUES ('example/one', 7, 'child-wait', 'root', 'Child wait', 'do the thing', '2026-01-01T00:00:00.000Z')`;
      const rows = (yield* snapshotRows(summary)).filter((row) => row.taskId === "child-wait");
      expect(rows).toMatchObject([
        {
          repo: "example/one",
          issue: 7,
          taskId: "child-wait",
          title: "Child wait",
          taskStatus: "working",
          parentTaskId: "root",
          stale: true,
          staleReason: "awaiting machine",
        },
      ]);
      // Attempt 0 stays off the wire: an older client decodes the row against a
      // positive-only attempt, and the sentinel key already says it is waiting.
      assert.strictEqual("attempt" in rows[0]!, false);
      yield* decodeRow(JSON.parse(JSON.stringify(rows[0])));
    }),
  ),
);

it.effect("等空位的行不算没人接手：清扫不为它发错过接手的事件", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO node_claims (
          fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
          state, fencing, attempt, parent_task_id, task_status, picked_up)
        VALUES ('coordinator', 'example/one', 7, 'child-sweep', 'redispatch', NULL,
          '1970-01-01T00:00:00.000Z', 'fleet', 'running', '0', 0, 'root', 'working', 0)`;
      const before = yield* revisionOf(summary);
      yield* summary.sweepStale;
      expect(yield* revisionOf(summary)).toBe(before);
    }),
  ),
);

it.effect("attempt-0 行派出去后，旧的等空位合成行被墓碑掉", () =>
  serviceTest(
    Effect.gen(function* () {
      const summary = yield* FleetSummary.FleetSummary;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO node_claims (
          fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
          state, fencing, attempt, parent_task_id, task_status, picked_up)
        VALUES ('coordinator', 'example/one', 7, 'child-gone', 'redispatch', NULL,
          '1970-01-01T00:00:00.000Z', 'fleet', 'released', '0', 0, 'root', 'working', 0)`;
      const rows = (yield* snapshotRows(summary)).filter((row) => row.taskId === "child-gone");
      const awaiting = rows[0];
      assert(awaiting !== undefined);
      // The tick assigns it: writeAssignmentAttempt over the same snapshot, then
      // announceAssignedRow with synthesizedHolder of the pre-assignment row.
      yield* sql`UPDATE node_claims SET holder_environment = 'environment-a', attempt = 1,
        fencing = '1', state = 'running', lease_until = '2999-01-01T00:00:00.000Z'
        WHERE task_id = 'child-gone'`;
      const live = yield* summary.subscribe({ cursor: yield* revisionOf(summary) });
      yield* summary.withPublishLock(
        sql.withTransaction(
          summary.announceAssignedRow(
            sql,
            { repo: "example/one", issue: 7, taskId: "child-gone" },
            awaiting.environmentId,
          ),
        ),
      );
      const upsert = yield* first(live);
      assert(upsert?.type === "upsert");
      expect(upsert.row.environmentId).toBe("environment-a");
      const tombstone = yield* first(live);
      assert(tombstone?.type === "tombstone");
      expect(tombstone.key.environmentId).toBe(awaiting.environmentId);
    }),
  ),
);

// quarantine: #105 a subtask whose holder went offline with its lease run out reads "environment offline" (last known, running, no redispatch button) instead of lease lost, so a board with the switch off has nothing to click
it.effect.fails(
  "a subtask row whose holder is offline and whose lease ran out reads lease lost, not environment offline",
  () =>
    serviceTest(
      Effect.gen(function* () {
        const summary = yield* FleetSummary.FleetSummary;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
        yield* sql`INSERT INTO node_claims (repo, issue, task_id, claimed_by, holder_environment, lease_until, state, attempt, parent_task_id, task_status, picked_up)
          VALUES ('example/one', 7, 'child', 'redispatch', 'environment-a', '2999-01-01T00:00:00.000Z', 'running', 1, 'root', 'working', 1)`;
        yield* summary.report("environment-a", task("child", { attempt: 1 }) as never);
        yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z' WHERE task_id = 'child'`;
        yield* sql`INSERT INTO fleet_environment_heartbeats (environment_id, last_seen) VALUES ('environment-a', '1970-01-01T00:00:00.000Z')`;
        yield* TestClock.adjust("100 seconds");
        yield* summary.sweepStale;
        const snapshot = yield* first(yield* summary.subscribe({}));
        if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(snapshot.rows.find((row) => row.taskId === "child")).toMatchObject({
          stale: true,
          staleReason: "lease lost",
        });
      }),
    ),
);
