import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTasks from "./FleetTasks.ts";

interface Harness {
  readonly claims: FleetClaims.FleetClaims["Service"];
  readonly redispatch: FleetRedispatch.FleetRedispatch["Service"];
  readonly summary: FleetSummary.FleetSummary["Service"];
  readonly terms: CoordinatorTerm.CoordinatorTerm["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly filename: string;
}

// The services share one file ledger over a single connection, as production's
// memoized ledger client does: claim writes and summary changes commit in one
// transaction.
const buildHarness = (
  filename: string,
  activeLeaseCap?: number,
  redispatchConfig: FleetRedispatch.FleetRedispatchConfig = { enabled: true },
  observeTerm = true,
) =>
  Effect.gen(function* () {
    const redispatchContext = yield* FleetRedispatch.layerForTest(
      filename,
      "coordinator",
      activeLeaseCap,
      redispatchConfig,
    ).pipe(Layer.build);
    // Claims and summary must be the service's own instances: summary state like
    // the awaiting-machine set lives in-memory in exactly one of them.
    const harness: Harness = {
      claims: Context.get(redispatchContext, FleetClaims.FleetClaims),
      redispatch: Context.get(redispatchContext, FleetRedispatch.FleetRedispatch),
      summary: Context.get(redispatchContext, FleetSummary.FleetSummary),
      terms: Context.get(redispatchContext, CoordinatorTerm.CoordinatorTerm),
      sql: Context.get(redispatchContext, SqlClient.SqlClient),
      filename,
    };
    yield* harness.sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
    // Rounds only decide while this machine holds a term: at term 0 the tick is
    // inert, so every deciding fixture starts from term 1 on "coordinator".
    // Re-observing the same row is a no-op, so restart harnesses may repeat it.
    if (observeTerm) {
      yield* harness.terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
    }
    return harness;
  });

const withLedger = <A, E, R>(
  body: (harness: Harness) => Effect.Effect<A, E, R>,
  activeLeaseCap?: number,
  redispatchConfig?: FleetRedispatch.FleetRedispatchConfig,
  observeTerm?: boolean,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-redispatch-" });
      const harness = yield* buildHarness(
        path.join(directory, "ledger.sqlite"),
        activeLeaseCap,
        redispatchConfig,
        observeTerm,
      );
      return yield* body(harness);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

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

const leaseInput = (
  taskId: string,
  idempotencyKey: string,
  attempt: number,
  fencing = String(attempt),
) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  attempt,
  fencing,
  idempotencyKey,
});

const statusInput = (
  taskId: string,
  status: "working" | "completed" | "failed" | "interrupted" | "cancelled",
  attempt: number,
  fencing = String(attempt),
) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  attempt,
  fencing,
  status,
});

// Presence ages with the same TestClock that expires leases: after a clock
// bump an online machine proves it is still there with a fresh heartbeat.
const presence = (
  claims: FleetClaims.FleetClaims["Service"],
  environmentId: string,
  sequence = 1,
) => claims.heartbeat(environmentId, { sequence, leases: [], accepts: { repos: ["example/one"] } });

interface LeaseSnapshot {
  readonly attempt: number;
  readonly fencing: string | null;
  readonly holder: string | null;
  readonly state: string | null;
  readonly status: string;
  readonly leaseUntil: string;
  readonly idempotencyKey: string | null;
}

const snapshotOf = (
  sql: SqlClient.SqlClient,
  taskId: string,
): Effect.Effect<LeaseSnapshot, SqlError.SqlError> =>
  Effect.map(
    sql<{
      readonly attempt: number;
      readonly fencing: string | null;
      readonly holder_environment: string | null;
      readonly state: string | null;
      readonly task_status: string;
      readonly lease_until: string;
      readonly claim_idempotency_key: string | null;
    }>`
      SELECT attempt, fencing, holder_environment, state, task_status, lease_until,
        claim_idempotency_key
      FROM node_claims WHERE repo = 'example/one' AND issue = 7 AND task_id = ${taskId}
    `,
    (rows) => {
      const row = rows[0];
      if (row === undefined) throw new Error(`missing lease row for ${taskId}`);
      return {
        attempt: row.attempt,
        fencing: row.fencing,
        holder: row.holder_environment,
        state: row.state,
        status: row.task_status,
        leaseUntil: row.lease_until,
        idempotencyKey: row.claim_idempotency_key,
      };
    },
  );

const revisionOf = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.gen(function* () {
    const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
    const event = pages[0];
    if (event?.type !== "snapshot") throw new Error("Expected snapshot");
    return event.revision;
  });

/** Force one lease expired without aging anything else in the fixture. */
const expireLease = (sql: SqlClient.SqlClient, taskId: string) =>
  sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z'
    WHERE repo = 'example/one' AND issue = 7 AND task_id = ${taskId}`;

// The matrix fixture: a parent root with subtasks on a machine that has gone
// silent, plus one online machine the redispatch can pick.
const seedFamily = (claims: FleetClaims.FleetClaims["Service"], subtasks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
    for (const taskId of subtasks) {
      yield* claims.claim(caller("machine-a"), claimInput(taskId, `claim-${taskId}`, "root"));
    }
    yield* presence(claims, "machine-b");
  });

it.effect("决策 tick：在跑的子任务不动，过期的子任务重派给在线机器，兄弟和父活不动", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-live", "child-dead"]);
      const before = yield* snapshotOf(sql, "child-live");
      const first = yield* redispatch.tick;
      assert.deepEqual(first.assigned, []);
      assert.strictEqual(first.coordinator, true);

      // machine-a stays alive and renews the lease of the subtask that keeps
      // running; only the one that stopped renewing is the broken taskId.
      yield* TestClock.adjust("30 seconds");
      yield* claims.heartbeat("machine-a", {
        sequence: 1,
        leases: [
          { repo: "example/one", issue: 7, taskId: "root", attempt: 1, fencing: "1" },
          { repo: "example/one", issue: 7, taskId: "child-live", attempt: 1, fencing: "1" },
        ],
      });
      yield* TestClock.adjust("61 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.taskId, "child-dead");
      assert.strictEqual(result.assigned[0]?.environmentId, "machine-b");
      assert.strictEqual(result.assigned[0]?.attempt, 2);

      const taken = yield* snapshotOf(sql, "child-dead");
      assert.strictEqual(taken.attempt, 2);
      assert.strictEqual(taken.fencing, "2");
      assert.strictEqual(taken.holder, "machine-b");
      assert.strictEqual(taken.status, "working");
      assert.strictEqual(taken.idempotencyKey, "redispatch\nexample/one\n7\nchild-dead\n1");

      const sibling = yield* snapshotOf(sql, "child-live");
      assert.strictEqual(sibling.attempt, before.attempt);
      assert.strictEqual(sibling.holder, "machine-a");
      const root = yield* snapshotOf(sql, "root");
      assert.strictEqual(root.attempt, 1);
      assert.strictEqual(root.holder, "machine-a");
    }),
  ),
);

it.effect("决策 tick 重派后：订阅方收到合成行变更，回放也带着它", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      const before = yield* Effect.gen(function* () {
        const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        const event = pages[0];
        if (event?.type !== "snapshot") throw new Error("Expected snapshot");
        return event.revision;
      });
      // Subscribed ahead of the write at the current revision: the first event
      // can only arrive live, never from replay.
      const live = yield* summary.subscribe({ cursor: before });
      // Events buffer in the subscription: no consumer needs to run ahead.
      yield* expireLease(sql, "child-dead");
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.taskId, "child-dead");

      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const snapshot = pages[0];
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const synthesized = snapshot.rows.find((row) => row.taskId === "child-dead");
      assert(synthesized !== undefined, "snapshot must carry the synthesized row");
      assert.strictEqual(synthesized.environmentId, "machine-b");

      // Guarantees the live stream terminates even if the tick wrote no change.
      yield* summary.report("machine-b", {
        type: "upsert-adhoc",
        threadId: "unblock",
        title: "unblock",
        sessionRun: "running",
        reason: "working",
        needsYou: false,
        lastProgress: "",
      });
      const change = yield* Stream.runCollect(live.pipe(Stream.take(1))).pipe(
        Effect.map((events) => events[0]),
      );
      assert(change?.type === "upsert", "the live change must be the synthesized-row upsert");
      assert.deepStrictEqual(change.row, synthesized);

      const replayedPages = yield* Stream.runCollect(
        (yield* summary.subscribe({ cursor: before })).pipe(Stream.take(1)),
      );
      const replayed = replayedPages[0];
      assert(replayed?.type === "upsert", "the replay must start with the synthesized-row upsert");
      assert.strictEqual(replayed.row.taskId, "child-dead");
      assert.strictEqual(replayed.row.environmentId, "machine-b");
    }),
  ),
);

it.effect("expired unpicked assignment remains visible until redispatched", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      yield* expireLease(sql, "child-dead");
      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const snapshot = pages[0];
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const expired = snapshot.rows.filter((row) => row.taskId === "child-dead");
      assert.strictEqual(expired.length, 1);
      assert.strictEqual(expired[0]?.attempt, 2);
      assert.strictEqual(expired[0]?.stale, true);
      assert.strictEqual(expired[0]?.staleReason, "missed pickup");
      yield* presence(claims, "machine-c");
      const claimRows =
        yield* sql<FleetTasks.ClaimRow>`SELECT * FROM node_claims WHERE task_id = 'child-dead'`;
      const claim = claimRows[0];
      if (claim === undefined) throw new Error("Expected claim");
      const assigned = yield* FleetTasks.assign(
        sql,
        claims.requireCoordinator,
        "coordinator",
        claim,
        { activeLeaseCap: 10, target: "machine-c" },
      );
      assert.strictEqual(assigned.outcome, "assigned");
      const next = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const nextSnapshot = next[0];
      if (nextSnapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const rows = nextSnapshot.rows.filter((row) => row.taskId === "child-dead");
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]?.attempt, 3);
      assert.strictEqual(rows[0]?.stale, false);
    }),
  ),
);

it.effect.each(["diverged", "unreadable", undefined] as const)(
  "pickup failure %s appears in coordinator snapshot",
  (pickupFailure) =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const current = yield* snapshotOf(sql, "child-dead");
        const result = yield* claims.reportStatus(caller("machine-b"), {
          ...statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
          ...(pickupFailure === undefined ? {} : { pickupFailure }),
        });
        assert.strictEqual(result.outcome, "recorded");
        const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        const snapshot = pages[0];
        if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
        const row = snapshot.rows.find((item) => item.taskId === "child-dead");
        assert.strictEqual(row?.taskStatus, "failed");
        assert.strictEqual(row?.staleReason, pickupFailure);
      }),
    ),
);
const renewAssignment = (
  claims: FleetClaims.FleetClaims["Service"],
  lease: LeaseSnapshot,
  sequence: number,
  taskId = "child-dead",
) =>
  claims.heartbeat("machine-b", {
    sequence,
    leases: [
      {
        repo: "example/one",
        issue: 7,
        taskId,
        attempt: lease.attempt,
        fencing: lease.fencing ?? "",
      },
    ],
    accepts: { repos: ["example/one"] },
  });

const pickedUpOf = (sql: SqlClient.SqlClient, taskId: string) =>
  Effect.map(
    sql<{ readonly picked_up: number }>`
      SELECT picked_up FROM node_claims
      WHERE repo = 'example/one' AND issue = 7 AND task_id = ${taskId}`,
    (rows) => rows[0]?.picked_up,
  );

// Keeps a live subscription's collection finite: an adhoc report from another
// machine is always the last event the tests wait for.
const unblockReport = {
  type: "upsert-adhoc" as const,
  threadId: "unblock",
  title: "unblock",
  sessionRun: "running" as const,
  reason: "working",
  needsYou: false,
  lastProgress: "",
};

it.effect.each(["diverged", "unreadable"] as const)(
  "pickup failure %s upserts the synthesized row on a live subscription",
  (pickupFailure) =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const current = yield* snapshotOf(sql, "child-dead");
        // The holder renews the lease it was handed, which marks the task picked up.
        yield* renewAssignment(claims, current, 2);
        assert.strictEqual(yield* pickedUpOf(sql, "child-dead"), 1);
        const live = yield* summary.subscribe({ cursor: yield* revisionOf(summary) });
        const result = yield* claims.reportStatus(caller("machine-b"), {
          ...statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
          pickupFailure,
        });
        assert.strictEqual(result.outcome, "recorded");
        yield* summary.report("machine-b", unblockReport);
        const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
        const change = events[0];
        assert(change?.type === "upsert", "the report must publish the synthesized row");
        assert.strictEqual(change.row.taskId, "child-dead");
        assert.strictEqual(change.row.taskStatus, "failed");
        assert.strictEqual(change.row.staleReason, pickupFailure);
        assert.strictEqual(change.row.stale, true);
      }),
    ),
);

it.effect(
  "a lease that runs out while nobody picked the task up publishes missed pickup once",
  () =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const afterTick = yield* revisionOf(summary);
        const live = yield* summary.subscribe({ cursor: afterTick });
        yield* summary.sweepStale;
        yield* TestClock.adjust("91 seconds");
        yield* summary.sweepStale;
        // A second sweep finds the same expired assignment and must stay quiet:
        // the live queue folds repeats of one row, so only the revisions show it.
        yield* summary.sweepStale;
        yield* summary.report("machine-b", unblockReport);
        const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
        const [missed, sentinel] = events;
        assert(missed?.type === "upsert", "the sweep must publish the expired assignment");
        assert.strictEqual(missed.row.taskId, "child-dead");
        assert.strictEqual(missed.row.environmentId, "machine-b");
        assert.strictEqual(missed.row.attempt, 2);
        assert.strictEqual(missed.row.stale, true);
        assert.strictEqual(missed.row.staleReason, "missed pickup");
        assert(sentinel?.type === "upsert" && sentinel.row.threadId === "unblock");
        assert.strictEqual(missed.revision, afterTick + 1);
        assert.strictEqual(sentinel.revision, afterTick + 2);
      }),
    ),
);

it.effect(
  "a reported failure without a reason code stays a plain failure after the lease runs out",
  () =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const current = yield* snapshotOf(sql, "child-dead");
        const live = yield* summary.subscribe({ cursor: yield* revisionOf(summary) });
        yield* claims.reportStatus(
          caller("machine-b"),
          statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
        );
        yield* TestClock.adjust("91 seconds");
        yield* summary.sweepStale;
        yield* summary.report("machine-b", unblockReport);
        const events = yield* Stream.runCollect(live.pipe(Stream.take(2)));
        assert(events[0]?.type === "upsert" && events[0].row.taskId === "child-dead");
        assert.strictEqual(events[0].row.taskStatus, "failed");
        assert(
          events[1]?.type === "upsert" && events[1].row.threadId === "unblock",
          "an expired lease must not republish a reported failure as a missed pickup",
        );
        const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        const snapshot = pages[0];
        if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
        const row = snapshot.rows.find((item) => item.taskId === "child-dead");
        assert.strictEqual(row?.taskStatus, "failed");
        assert.strictEqual(row?.staleReason, undefined);
        assert.strictEqual(row?.stale, false);
      }),
    ),
);

const pickupFailureOf = (sql: SqlClient.SqlClient, taskId: string) =>
  Effect.map(
    sql<{ readonly pickup_failure: string | null }>`
      SELECT pickup_failure FROM node_claims
      WHERE repo = 'example/one' AND issue = 7 AND task_id = ${taskId}`,
    (rows) => rows[0]?.pickup_failure,
  );

it.effect("a redispatch clears the pickup failure of the attempt it replaces", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const first = yield* snapshotOf(sql, "child-dead");
      yield* claims.reportStatus(caller("machine-b"), {
        ...statusInput("child-dead", "failed", first.attempt, first.fencing ?? ""),
        pickupFailure: "diverged",
      });
      assert.strictEqual(yield* pickupFailureOf(sql, "child-dead"), "diverged");
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const next = yield* snapshotOf(sql, "child-dead");
      assert.strictEqual(next.attempt, first.attempt + 1);
      assert.strictEqual(yield* pickupFailureOf(sql, "child-dead"), null);
      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const snapshot = pages[0];
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const row = snapshot.rows.find((item) => item.taskId === "child-dead");
      assert.strictEqual(row?.attempt, next.attempt);
      assert.strictEqual(row?.staleReason, undefined);
    }),
  ),
);

it.effect("a new claim attempt clears the pickup failure of the attempt it takes over", () =>
  withLedger(({ claims, sql }) =>
    Effect.gen(function* () {
      const first = yield* claims.claim(caller("machine-a"), claimInput("solo", "claim-solo-1"));
      assert.strictEqual(first.outcome, "claimed");
      yield* claims.reportStatus(caller("machine-a"), {
        ...statusInput("solo", "failed", 1),
        pickupFailure: "unreadable",
      });
      assert.strictEqual(yield* pickupFailureOf(sql, "solo"), "unreadable");
      yield* expireLease(sql, "solo");
      const second = yield* claims.claim(caller("machine-c"), claimInput("solo", "claim-solo-2"));
      assert.strictEqual(second.outcome, "claimed");
      assert.strictEqual((yield* snapshotOf(sql, "solo")).attempt, 2);
      assert.strictEqual(yield* pickupFailureOf(sql, "solo"), null);
    }),
  ),
);

it.effect("a claims table created before pickup_failure upgrades and records a failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-upgrade-" });
      const filename = path.join(directory, "ledger.sqlite");
      // The shape main shipped with picked_up and without pickup_failure.
      yield* Effect.gen(function* () {
        const old = yield* SqlClient.SqlClient;
        yield* old`
          CREATE TABLE node_claims (
            fleet_id TEXT NOT NULL, repo TEXT NOT NULL, issue INTEGER NOT NULL,
            task_id TEXT NOT NULL, claimed_by TEXT NOT NULL, holder_environment TEXT,
            lease_until TEXT NOT NULL, executor TEXT, state TEXT NOT NULL DEFAULT 'running',
            fencing TEXT, attempt INTEGER NOT NULL, claim_idempotency_key TEXT,
            renew_idempotency_key TEXT, renew_lease_until TEXT, release_idempotency_key TEXT,
            parent_task_id TEXT, task_status TEXT NOT NULL DEFAULT 'working',
            picked_up INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (repo, issue, task_id)
          )`;
        yield* old`
          INSERT INTO node_claims (fleet_id, repo, issue, task_id, claimed_by, holder_environment,
            lease_until, executor, state, fencing, attempt, parent_task_id, task_status)
          VALUES ('coordinator', 'example/one', 7, 'child-old', 'redispatch', 'machine-b',
            '2999-01-01T00:00:00.000Z', 'fleet', 'running', '2', 2, 'root', 'working')`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      const { claims, summary, sql } = yield* buildHarness(filename);
      assert.strictEqual(yield* pickupFailureOf(sql, "child-old"), null);
      const result = yield* claims.reportStatus(caller("machine-b"), {
        ...statusInput("child-old", "failed", 2, "2"),
        pickupFailure: "diverged",
      });
      assert.strictEqual(result.outcome, "recorded");
      assert.strictEqual(yield* pickupFailureOf(sql, "child-old"), "diverged");
      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const snapshot = pages[0];
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const row = snapshot.rows.find((item) => item.taskId === "child-old");
      assert.strictEqual(row?.taskStatus, "failed");
      assert.strictEqual(row?.staleReason, "diverged");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a stored row of the holder shows the pickup failure recorded on its claim", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const current = yield* snapshotOf(sql, "child-dead");
      // The holder reported a row of its own before it failed, so the snapshot
      // reads the stored row and not a synthesized one.
      yield* summary.report("machine-b", {
        type: "upsert-task",
        repo: "example/one",
        issue: 7,
        taskId: "child-dead",
        threadId: "thread-child-dead",
        title: "child dead",
        sessionRun: "running",
        reason: "working",
        needsYou: false,
        lastProgress: "",
      });
      yield* claims.reportStatus(caller("machine-b"), {
        ...statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
        pickupFailure: "unreadable",
      });
      const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const snapshot = pages[0];
      if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
      const rows = snapshot.rows.filter((item) => item.taskId === "child-dead");
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]?.threadId, "thread-child-dead");
      assert.strictEqual(rows[0]?.taskStatus, "failed");
      assert.strictEqual(rows[0]?.staleReason, "unreadable");
    }),
  ),
);

it.effect("a later status without a pickup failure clears the recorded one", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const current = yield* snapshotOf(sql, "child-dead");
      yield* claims.reportStatus(caller("machine-b"), {
        ...statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
        pickupFailure: "diverged",
      });
      assert.strictEqual(yield* pickupFailureOf(sql, "child-dead"), "diverged");
      yield* claims.reportStatus(
        caller("machine-b"),
        statusInput("child-dead", "completed", current.attempt, current.fencing ?? ""),
      );
      assert.strictEqual(yield* pickupFailureOf(sql, "child-dead"), null);
    }),
  ),
);

it.effect("a status report waits for the summary publish lock before it commits", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-dead"]);
      yield* expireLease(sql, "child-dead");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const current = yield* snapshotOf(sql, "child-dead");
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* summary
        .withPublishLock(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(held);
      const report = yield* claims
        .reportStatus(caller("machine-b"), {
          ...statusInput("child-dead", "failed", current.attempt, current.fencing ?? ""),
          pickupFailure: "diverged",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.strictEqual(report.pollUnsafe(), undefined, "the report must wait for the lock");
      assert.strictEqual((yield* snapshotOf(sql, "child-dead")).status, "working");
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(report)).outcome, "recorded");
      assert.strictEqual((yield* snapshotOf(sql, "child-dead")).status, "failed");
    }),
  ),
);

type LiveEvents = Effect.Success<ReturnType<FleetSummary.FleetSummary["Service"]["subscribe"]>>;

const takeLive = (summary: FleetSummary.FleetSummary["Service"], live: LiveEvents, count: number) =>
  Effect.gen(function* () {
    yield* summary.report("machine-b", unblockReport);
    return yield* Stream.runCollect(live.pipe(Stream.take(count)));
  });

it.effect(
  "a decision round that moves a failed assignment to another machine tombstones the old row",
  () =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const first = yield* snapshotOf(sql, "child-dead");
        yield* claims.reportStatus(caller("machine-b"), {
          ...statusInput("child-dead", "failed", first.attempt, first.fencing ?? ""),
          pickupFailure: "diverged",
        });
        yield* sql`DELETE FROM fleet_environment_heartbeats WHERE environment_id = 'machine-b'`;
        yield* presence(claims, "machine-c");
        yield* expireLease(sql, "child-dead");
        const live = yield* summary.subscribe({ cursor: yield* revisionOf(summary) });
        const round = yield* redispatch.tick;
        assert.strictEqual(round.assigned[0]?.environmentId, "machine-c");
        const events = yield* takeLive(summary, live, 3);
        const tombstone = events.find((event) => event.type === "tombstone");
        assert(tombstone?.type === "tombstone", "the failed row of the old holder must go");
        assert.strictEqual(tombstone.key.environmentId, "machine-b");
        assert.strictEqual(tombstone.key.taskId, "child-dead");
      }),
    ),
);

it.effect(
  "a decision round that gives a failed assignment to the same machine tombstones nothing",
  () =>
    withLedger(({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-dead"]);
        yield* expireLease(sql, "child-dead");
        assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
        const first = yield* snapshotOf(sql, "child-dead");
        yield* claims.reportStatus(caller("machine-b"), {
          ...statusInput("child-dead", "failed", first.attempt, first.fencing ?? ""),
          pickupFailure: "diverged",
        });
        yield* expireLease(sql, "child-dead");
        const live = yield* summary.subscribe({ cursor: yield* revisionOf(summary) });
        const round = yield* redispatch.tick;
        assert.strictEqual(round.assigned[0]?.environmentId, "machine-b");
        const events = yield* takeLive(summary, live, 2);
        assert.deepStrictEqual(
          events.map((event) => event.type),
          ["upsert", "upsert"],
        );
        assert(events[0]?.type === "upsert" && events[0].row.taskId === "child-dead");
        assert.strictEqual(events[0].row.stale, false);
      }),
    ),
);

it.effect("决策 tick：写入过期（快照后被别的写入方改过）的行不记变更，只记真正派出的那一行", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a", "child-b"]);
      yield* expireLease(sql, "child-a");
      yield* expireLease(sql, "child-b");
      // Assigning child-a moves child-b the way a racing writer would: after the
      // tick read its rows, child-b is already assigned elsewhere, so the
      // assignment write for child-b finds a changed row and answers stale.
      yield* sql`
        CREATE TEMP TRIGGER racing_writer AFTER UPDATE ON node_claims
        WHEN NEW.task_id = 'child-a' AND NEW.claimed_by = 'redispatch'
        BEGIN
          UPDATE node_claims SET claimed_by = 'redispatch',
            holder_environment = 'machine-b', lease_until = '2999-01-01T00:00:00.000Z',
            state = 'running', attempt = attempt + 1, picked_up = 0
          WHERE task_id = 'child-b';
        END
      `.pipe(Effect.orDie);
      const revisionBefore = yield* revisionOf(summary);
      const result = yield* redispatch.tick;
      assert.deepEqual(
        result.assigned.map((entry) => entry.taskId),
        ["child-a"],
      );
      assert.deepEqual(result.awaitingMachine, []);
      // Only the assigned row is announced: the stale one is the racing writer's.
      assert.strictEqual(yield* revisionOf(summary), revisionBefore + 1);
      const changes = yield* sql<{ readonly row_id: string }>`
        SELECT row_id FROM fleet_summary_changes WHERE revision > ${revisionBefore}
      `;
      assert.strictEqual(changes.length, 1);
      assert(changes[0]?.row_id.includes("child-a"));
    }),
  ),
);

it.effect("决策 tick：根租约过期不重派，子任务判断只看子任务行", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.taskId, "child-a");
      const root = yield* snapshotOf(sql, "root");
      assert.strictEqual(root.attempt, 1);
      assert.strictEqual(root.holder, "machine-a");
    }),
  ),
);

it.effect("决策 tick：父链成环的子任务算父链已结束，不重派也不挂住", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      // fleet_claim accepts any parentTaskId over MCP, so a cyclic chain is a
      // state production can hold. Before the cycle guard worked, the tick
      // spun in parentEnded and never returned.
      yield* sql`UPDATE node_claims SET parent_task_id = 'child-a'
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'root'`;
      yield* expireLease(sql, "child-a");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.strictEqual(result.coordinator, true);
      assert.deepEqual(result.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 1);
    }),
  ),
);

it.effect("决策 tick：已完成的子任务过期也不重派，已取消的子任务过期也不重派", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-done", "child-cancelled"]);
      yield* claims.reportStatus(caller("machine-a"), statusInput("child-done", "completed", 1));
      yield* claims.reportStatus(
        caller("machine-a"),
        statusInput("child-cancelled", "cancelled", 1),
      );
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-done")).attempt, 1);
      assert.strictEqual((yield* snapshotOf(sql, "child-cancelled")).attempt, 1);
    }),
  ),
);

it.effect("决策 tick：失败的子任务到期后重派、到期前不动；被打断的到期也不自动派", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-failed", "child-interrupted"]);
      yield* claims.reportStatus(caller("machine-a"), statusInput("child-failed", "failed", 1));
      yield* claims.reportStatus(
        caller("machine-a"),
        statusInput("child-interrupted", "interrupted", 1),
      );
      const early = yield* redispatch.tick;
      assert.deepEqual(early.assigned, []);
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.deepEqual(
        result.assigned.map((entry) => entry.taskId),
        ["child-failed"],
      );
      assert.strictEqual((yield* snapshotOf(sql, "child-failed")).attempt, 2);
      assert.strictEqual((yield* snapshotOf(sql, "child-interrupted")).attempt, 1);
    }),
  ),
);

it.effect("决策 tick：释放但还没上报终态的子任务立即重派，不等过期", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* claims.release(caller("machine-a"), leaseInput("child-a", "release-a", 1));
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.taskId, "child-a");
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 2);
    }),
  ),
);

it.effect("决策 tick：父活完成或取消后子任务不重派，父行缺失同样不重派", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("mid", "claim-mid", "root"));
      yield* claims.claim(caller("machine-a"), claimInput("leaf", "claim-leaf", "mid"));
      yield* claims.claim(caller("machine-a"), claimInput("orphan", "claim-orphan", "ghost"));
      yield* presence(claims, "machine-b");
      yield* claims.reportStatus(caller("machine-a"), statusInput("root", "completed", 1));
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "mid")).attempt, 1);
      assert.strictEqual((yield* snapshotOf(sql, "leaf")).attempt, 1);
      assert.strictEqual((yield* snapshotOf(sql, "orphan")).attempt, 1);
    }),
  ),
);

it.effect("决策 tick：父活只是过期不算结束，孙任务照常随子任务链重派", () =>
  withLedger(({ claims, redispatch }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("mid", "claim-mid", "root"));
      yield* claims.claim(caller("machine-a"), claimInput("leaf", "claim-leaf", "mid"));
      yield* presence(claims, "machine-b");
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned.map((entry) => entry.taskId).toSorted(), ["leaf", "mid"]);
    }),
  ),
);

it.effect("旧机迟到续期：重派前按过期拒为 stale，重派后按 fencing 拒为 stale", () =>
  withLedger(({ claims, redispatch }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* TestClock.adjust("91 seconds");
      const early = yield* claims.renew(caller("machine-a"), leaseInput("child-a", "renew-a", 1));
      assert.strictEqual(early.outcome, "stale");
      yield* presence(claims, "machine-b", 2);
      yield* redispatch.tick;
      const late = yield* claims.renew(caller("machine-a"), leaseInput("child-a", "renew-b", 1));
      assert.strictEqual(late.outcome, "stale");
      const released = yield* claims.release(
        caller("machine-a"),
        leaseInput("child-a", "release-a", 1),
      );
      assert.strictEqual(released.outcome, "stale");
    }),
  ),
);

it.effect("旧机迟到回报完成：接管前的事实生效并不再重派，接管后的写按 fencing 拒为 stale", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-early", "child-late"]);
      yield* TestClock.adjust("91 seconds");
      const recorded = yield* claims.reportStatus(
        caller("machine-a"),
        statusInput("child-early", "completed", 1),
      );
      assert.strictEqual(recorded.outcome, "recorded");
      yield* presence(claims, "machine-b", 2);
      yield* redispatch.tick;
      assert.strictEqual((yield* snapshotOf(sql, "child-early")).attempt, 1);
      assert.strictEqual((yield* snapshotOf(sql, "child-late")).attempt, 2);

      const stale = yield* claims.reportStatus(
        caller("machine-a"),
        statusInput("child-late", "completed", 1),
      );
      assert.strictEqual(stale.outcome, "stale");
      assert.strictEqual((yield* snapshotOf(sql, "child-late")).status, "working");
    }),
  ),
);

it.effect("同一 tick 重跑：顺序重放不产生第二个 attempt，两个实例并发只落一个新 attempt", () =>
  withLedger(({ claims, redispatch, sql, filename }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);

      const replayed = yield* redispatch.tick;
      const repeated = yield* redispatch.tick;
      assert.strictEqual(replayed.assigned.length, 1);
      assert.deepEqual(repeated.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 2);

      // A second service instance over the same file is the restart-replay and
      // two-instances shape; both races must converge on the one attempt.
      yield* sql`UPDATE node_claims SET attempt = 1, fencing = '1', state = 'running',
        task_status = 'working', holder_environment = 'machine-a', claimed_by = 'machine-a',
        lease_until = '1970-01-01T00:00:00.000Z'
        WHERE task_id = 'child-a'`;
      const second = yield* buildHarness(filename);
      yield* presence(claims, "machine-b", 3);
      const results = yield* Effect.all([redispatch.tick, second.redispatch.tick], {
        concurrency: "unbounded",
      });
      const totalAssigned = results.flatMap((result) => result.assigned);
      assert.strictEqual(totalAssigned.length, 1);
      const row = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(row.attempt, 2);
      assert.strictEqual(row.fencing, "2");
    }),
  ),
);

it.effect("任期 0：开关开着也不决策，过期的子任务一行不动，awaiting 和 capped 集合清空", () =>
  withLedger(
    ({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-a"]);
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          threadId: "thread-child-a",
          title: "child a",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "halfway",
        });
        yield* TestClock.adjust("91 seconds");
        yield* presence(claims, "machine-b", 2);
        // Term 0 cannot produce these sets: no round ever decides. Presetting
        // the marks is the precondition the clear has to erase, the same shape
        // the tick-error test writes into memory by hand.
        yield* summary.setAwaitingMachine([{ repo: "example/one", issue: 7, taskId: "child-a" }]);
        yield* summary.setRedispatchCapped([{ repo: "example/one", issue: 7, taskId: "child-a" }]);

        const result = yield* redispatch.tick;
        assert.strictEqual(result.coordinator, false);
        assert.deepEqual(result.assigned, []);
        assert.deepEqual(result.awaitingMachine, []);
        const row = yield* snapshotOf(sql, "child-a");
        assert.strictEqual(row.attempt, 1);
        assert.strictEqual(row.holder, "machine-a");

        yield* summary.sweepStale;
        const cleared = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        // Both managed marks are gone: neither "awaiting machine" nor
        // "redispatch cap reached" survives, so the row falls back to the
        // plain staleness of a silent machine with an expired lease.
        assert.strictEqual(cleared[0]?.stale_reason, "environment offline");
      }),
    undefined,
    undefined,
    false,
  ),
);

it.effect("协调者换任期：不是本机任期时整轮不动，夺回任期后决策恢复", () =>
  withLedger(({ claims, redispatch, sql, terms }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);

      // Another machine holds a newer term: this machine's round decides nothing.
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      const foreign = yield* redispatch.tick;
      assert.strictEqual(foreign.coordinator, false);
      assert.deepEqual(foreign.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 1);

      // The term comes back to this machine at a higher number: the loop resumes
      // and produces exactly one new attempt, even replayed.
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 3, "coordinator");
      const home = yield* redispatch.tick;
      assert.strictEqual(home.coordinator, true);
      assert.strictEqual(home.assigned.length, 1);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 2);
      const replayed = yield* redispatch.tick;
      assert.deepEqual(replayed.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 2);
    }),
  ),
);

it.effect("选机：只选在线且没满额的机器，同一轮内的分配立即占额", () =>
  withLedger(
    ({ claims, redispatch, sql }) =>
      Effect.gen(function* () {
        // The coordinator holds the parent root: at cap 1 it is full itself.
        yield* claims.claim(caller("coordinator"), claimInput("root", "claim-root"));
        yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
        yield* claims.claim(caller("machine-a"), claimInput("child-b", "claim-b", "root"));
        // machine-b's load is its own root-shaped lease: releasing it later must
        // not turn it into a redispatch candidate the way a released subtask is.
        yield* claims.claim(caller("machine-b"), claimInput("busy", "claim-busy"));
        yield* presence(claims, "machine-b");
        yield* presence(claims, "machine-c", 2);
        // Only the redispatch candidates expire; every other lease stays live.
        yield* expireLease(sql, "child-a");
        yield* expireLease(sql, "child-b");

        // Cap is 1: machine-b is full holding `busy`, the coordinator is full
        // holding the root. The first assignment fills machine-c inside the same
        // round, so the second subtask stays waiting instead of piling on.
        const result = yield* redispatch.tick;
        assert.strictEqual(result.assigned.length, 1);
        assert.strictEqual(result.assigned[0]?.environmentId, "machine-c");
        assert.strictEqual(result.assigned[0]?.taskId, "child-a");
        assert.deepEqual(
          result.awaitingMachine.map((entry) => entry.taskId),
          ["child-b"],
        );

        // Freeing capacity lets the next round take the one left waiting.
        yield* claims.release(caller("machine-b"), leaseInput("busy", "release-busy", 1));
        const next = yield* redispatch.tick;
        assert.strictEqual(next.assigned.length, 1);
        assert.strictEqual(next.assigned[0]?.taskId, "child-b");
      }),
    1,
  ),
);
it.effect("等机器：协调者不靠自己在跑算在线，要自己声明过才是兜底，没有别的机器时派给它", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
      yield* TestClock.adjust("91 seconds");
      const revisionBefore = yield* revisionOf(summary);
      const undeclared = yield* redispatch.tick;
      assert.deepEqual(undeclared.assigned, []);
      // No machine, nothing assigned: no synthesized row, no change recorded.
      assert.strictEqual(yield* revisionOf(summary), revisionBefore);
      assert.deepEqual(
        undeclared.awaitingMachine.map((entry) => entry.taskId),
        ["child-a"],
      );
      assert.deepEqual(yield* sql`SELECT environment_id FROM fleet_environment_heartbeats`, []);

      yield* presence(claims, "coordinator");
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.environmentId, "coordinator");
    }),
  ),
);

it.effect("等机器：所有候选都满额时这轮不派、保持过期待派，awaiting 集合驱出看板的等机器标记", () =>
  withLedger(
    ({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        // The coordinator itself holds the parent root and machine-b its own lease,
        // so at cap 1 every online machine is full.
        yield* claims.claim(caller("coordinator"), claimInput("root", "claim-root"));
        yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
        yield* claims.claim(caller("machine-b"), claimInput("busy-b", "claim-busy", "root"));
        yield* presence(claims, "machine-b");
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          threadId: "thread-child-a",
          title: "child a",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "halfway",
        });
        yield* expireLease(sql, "child-a");

        const waiting = yield* redispatch.tick;
        assert.deepEqual(waiting.assigned, []);
        assert.deepEqual(waiting.awaitingMachine, [
          { repo: "example/one", issue: 7, taskId: "child-a" },
        ]);
        assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 1);

        yield* summary.sweepStale;
        const rows = yield* sql<{ readonly stale: number; readonly stale_reason: string | null }>`
        SELECT stale, stale_reason FROM fleet_summary_rows
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
      `;
        assert.strictEqual(rows[0]?.stale, 1);
        assert.strictEqual(rows[0]?.stale_reason, "awaiting machine");

        // machine-c comes online; the next round dispatches and the marker clears.
        yield* presence(claims, "machine-c", 2);
        const next = yield* redispatch.tick;
        assert.strictEqual(next.assigned.length, 1);
        assert.strictEqual(next.assigned[0]?.environmentId, "machine-c");
        assert.deepEqual(next.awaitingMachine, []);
        yield* summary.sweepStale;
        const cleared = yield* sql<{
          readonly stale: number;
          readonly stale_reason: string | null;
        }>`
        SELECT stale, stale_reason FROM fleet_summary_rows
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
      `;
        assert.strictEqual(cleared[0]?.stale, 1);
        assert.strictEqual(cleared[0]?.stale_reason, "lease lost");
      }),
    1,
  ),
);

it.effect("在途老数据：#450 前形状的行没有父链、不参与重派，过期就是过期", () =>
  withLedger(({ redispatch, sql }) =>
    Effect.gen(function* () {
      // The true pre-#450 shape: the schema carries no parent linkage at all
      // (NULL default) and task_status is only the column default. Rows like
      // these predate subtasks, so there is nothing to redispatch — expiry
      // shows as expiry, exactly the pre-merge behavior.
      yield* sql`
        INSERT INTO node_claims (
          fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
          state, fencing, attempt, claim_idempotency_key
        ) VALUES
          ('coordinator', 'example/one', 7, 'root', 'session-a', 'machine-a', '1970-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'old-root')
      `;
      yield* sql`
        INSERT INTO fleet_environment_heartbeats (environment_id, last_seen)
        VALUES ('machine-b', '2999-01-01T00:00:00.000Z')
      `;
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned, []);
      const root = yield* snapshotOf(sql, "root");
      assert.strictEqual(root.attempt, 1);
      assert.strictEqual(root.holder, "machine-a");
      assert.strictEqual(root.status, "working");
    }),
  ),
);

it.effect("开关关着：不写任何租约、不写心跳，行为和合入前完全一样", () =>
  withLedger(
    ({ claims, redispatch, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-a"]);
        yield* TestClock.adjust("91 seconds");
        yield* presence(claims, "machine-b", 2);
        const result = yield* redispatch.tick;
        assert.strictEqual(result.coordinator, false);
        assert.deepEqual(result.assigned, []);
        assert.deepEqual(result.awaitingMachine, []);

        // The expired lease is untouched: same attempt, same dead holder.
        const row = yield* snapshotOf(sql, "child-a");
        assert.strictEqual(row.attempt, 1);
        assert.strictEqual(row.holder, "machine-a");

        // Not even the coordinator's own presence row is written.
        const heartbeats = yield* sql<{ readonly environment_id: string }>`
          SELECT environment_id FROM fleet_environment_heartbeats
        `;
        assert.deepEqual(heartbeats.map((entry) => entry.environment_id).toSorted(), ["machine-b"]);
      }),
    undefined,
    { enabled: false },
  ),
);

it.effect("矩阵·在跑：续期与回报照收，换任期与同 tick 两次都不动这行", () =>
  withLedger(({ claims, redispatch, sql, terms }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      const renew = yield* claims.renew(caller("machine-a"), leaseInput("child-a", "renew-a", 1));
      assert.strictEqual(renew.outcome, "renewed");
      const report = yield* claims.reportStatus(
        caller("machine-a"),
        statusInput("child-a", "working", 1),
      );
      assert.strictEqual(report.outcome, "recorded");

      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      const foreign = yield* redispatch.tick;
      assert.strictEqual(foreign.coordinator, false);
      assert.deepEqual(foreign.assigned, []);
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 3, "coordinator");

      const first = yield* redispatch.tick;
      const second = yield* redispatch.tick;
      assert.deepEqual(first.assigned, []);
      assert.deepEqual(second.assigned, []);
      const row = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(row.attempt, 1);
      assert.strictEqual(row.holder, "machine-a");
      assert.strictEqual(row.status, "working");
    }),
  ),
);

it.effect("矩阵·已完成：换任期与两次 tick 都不产生新尝试", () =>
  withLedger(({ claims, redispatch, sql, terms }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* claims.reportStatus(caller("machine-a"), statusInput("child-a", "completed", 1));
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);

      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      const foreign = yield* redispatch.tick;
      assert.deepEqual(foreign.assigned, []);
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 3, "coordinator");

      const first = yield* redispatch.tick;
      const second = yield* redispatch.tick;
      assert.deepEqual(first.assigned, []);
      assert.deepEqual(second.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 1);
    }),
  ),
);

it.effect(
  "矩阵·已失败：到期重派一次，迟到续期与迟到回报都拒为 stale，换任期与两次 tick 不重复",
  () =>
    withLedger(({ claims, redispatch, sql, terms }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-a"]);
        yield* claims.reportStatus(caller("machine-a"), statusInput("child-a", "failed", 1));
        yield* TestClock.adjust("91 seconds");
        yield* presence(claims, "machine-b", 2);

        yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
        const foreign = yield* redispatch.tick;
        assert.deepEqual(foreign.assigned, []);
        yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 3, "coordinator");

        const first = yield* redispatch.tick;
        const second = yield* redispatch.tick;
        assert.strictEqual(first.assigned.length, 1);
        assert.strictEqual(first.assigned[0]?.attempt, 2);
        assert.deepEqual(second.assigned, []);

        // Late renew and late report from the dead machine's first attempt both
        // lose to fencing now that attempt 2 exists.
        const renew = yield* claims.renew(caller("machine-a"), leaseInput("child-a", "renew-a", 1));
        assert.strictEqual(renew.outcome, "stale");
        const report = yield* claims.reportStatus(
          caller("machine-a"),
          statusInput("child-a", "failed", 1),
        );
        assert.strictEqual(report.outcome, "stale");
        assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 2);
      }),
    ),
);

it.effect("矩阵·父活已结束：换任期与两次 tick 都不重派子任务", () =>
  withLedger(({ claims, redispatch, sql, terms }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* claims.reportStatus(caller("machine-a"), statusInput("root", "completed", 1));
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 2);

      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      const foreign = yield* redispatch.tick;
      assert.deepEqual(foreign.assigned, []);
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 3, "coordinator");

      const first = yield* redispatch.tick;
      const second = yield* redispatch.tick;
      assert.deepEqual(first.assigned, []);
      assert.deepEqual(second.assigned, []);
      assert.strictEqual((yield* snapshotOf(sql, "child-a")).attempt, 1);
    }),
  ),
);

it.effect("重试上限：失败到第三次尝试后过期不再重派，停在已失败", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      for (let round = 0; round < 2; round++) {
        // The holder of the current attempt reports it failed: round 0 is
        // machine-a's attempt 1, round 1 is machine-b's attempt 2.
        const holder = round === 0 ? "machine-a" : "machine-b";
        const report = yield* claims.reportStatus(
          caller(holder),
          statusInput("child-a", "failed", round + 1),
        );
        assert.strictEqual(report.outcome, "recorded");
        yield* TestClock.adjust("91 seconds");
        yield* presence(claims, "machine-b", round + 2);
        const tick = yield* redispatch.tick;
        assert.strictEqual(tick.assigned.length, 1);
      }
      const third = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(third.attempt, 3);

      // The third attempt fails too and expires: the cap keeps it failed and
      // visible instead of spawning attempt 4 forever.
      const report = yield* claims.reportStatus(
        caller("machine-b"),
        statusInput("child-a", "failed", 3),
      );
      assert.strictEqual(report.outcome, "recorded");
      yield* TestClock.adjust("91 seconds");
      yield* presence(claims, "machine-b", 4);
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned, []);
      const row = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(row.attempt, 3);
      assert.strictEqual(row.status, "failed");
    }),
  ),
);

it.effect("竞态：两个写入者拿同一份过期快照，只落一个新 attempt", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* expireLease(sql, "child-a");
      void redispatch;

      // Both writers read the same expired snapshot and write one after the
      // other: the guard makes the second one lose inside its own transaction.
      const rows = yield* sql<FleetTasks.ClaimRow>`
        SELECT * FROM node_claims WHERE task_id = 'child-a'
      `;
      const snapshot = rows[0];
      assert.notStrictEqual(snapshot, undefined);
      if (snapshot === undefined) return;
      const leaseUntil = "2999-01-01T00:00:00.000Z";
      const nowIso = "1970-01-01T00:02:00.000Z";
      const first = yield* FleetTasks.writeAssignmentAttempt(
        sql,
        snapshot,
        "machine-b",
        nowIso,
        leaseUntil,
      );
      const second = yield* FleetTasks.writeAssignmentAttempt(
        sql,
        snapshot,
        "machine-c",
        nowIso,
        leaseUntil,
      );
      assert.strictEqual(first, 2);
      assert.strictEqual(second, null);

      const row = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(row.attempt, 2);
      assert.strictEqual(row.holder, "machine-b");
    }),
  ),
);

it.effect("看板：lease lost 的行进等机器、派出去后落回 lease lost", () =>
  withLedger(
    ({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        // The coordinator itself holds the parent root, so at cap 1 it is full.
        yield* claims.claim(caller("coordinator"), claimInput("root", "claim-root"));
        yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
        yield* presence(claims, "machine-b");
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          threadId: "thread-child-a",
          title: "child a",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "halfway",
        });
        yield* expireLease(sql, "child-a");

        // The row starts from the plain lease-lost stale state.
        yield* summary.sweepStale;
        const before = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        assert.strictEqual(before[0]?.stale_reason, "lease lost");

        // machine-b is full at cap 1, so nothing dispatches: the awaiting set
        // moves the row to 等机器.
        yield* claims.claim(caller("machine-b"), claimInput("busy", "claim-busy"));
        yield* presence(claims, "machine-b", 2);
        const waiting = yield* redispatch.tick;
        assert.deepEqual(waiting.assigned, []);
        assert.deepEqual(
          waiting.awaitingMachine.map((entry) => entry.taskId),
          ["child-a"],
        );
        yield* summary.sweepStale;
        const awaitingRow = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        assert.strictEqual(awaitingRow[0]?.stale_reason, "awaiting machine");

        // capacity comes back; the task dispatches and the row falls back to
        // lease lost — the old machine still holds no lease for it.
        yield* claims.release(caller("machine-b"), leaseInput("busy", "release-busy", 1));
        const dispatched = yield* redispatch.tick;
        assert.strictEqual(dispatched.assigned.length, 1);
        yield* summary.sweepStale;
        const after = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        assert.strictEqual(after[0]?.stale_reason, "lease lost");
      }),
    1,
  ),
);

it.effect("开关关着：到顶的子任务在 sweep 后不标任何陈旧，和合入前一样", () =>
  withLedger(
    ({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        yield* seedFamily(claims, ["child-a"]);
        yield* claims.reportStatus(caller("machine-a"), statusInput("child-a", "failed", 1));
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          threadId: "thread-child-a",
          title: "child a",
          sessionRun: "failed",
          reason: "working",
          needsYou: false,
          lastProgress: "",
        });
        // Burn the attempt budget directly: attempt 3, failed, lease dead.
        yield* sql`UPDATE node_claims SET attempt = 3, fencing = '3',
          lease_until = '1970-01-01T00:00:00.000Z'
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'`;

        yield* redispatch.tick;
        yield* summary.sweepStale;
        const rows = yield* sql<{ readonly stale: number; readonly stale_reason: string | null }>`
          SELECT stale, stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        // 开关关着，cap 集合为空，这行就是个普通的失败终态行：什么都不标。
        assert.strictEqual(rows[0]?.stale, 0);
        assert.strictEqual(rows[0]?.stale_reason, null);
      }),
    undefined,
    { enabled: false },
  ),
);

it.effect("开关开着：到顶的子任务由 tick 写进 cap 集合，sweep 标出重试到头", () =>
  withLedger(({ claims, redispatch, summary, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* claims.reportStatus(caller("machine-a"), statusInput("child-a", "failed", 1));
      yield* summary.report("machine-a", {
        type: "upsert-task",
        repo: "example/one",
        issue: 7,
        taskId: "child-a",
        threadId: "thread-child-a",
        title: "child a",
        sessionRun: "failed",
        reason: "working",
        needsYou: false,
        lastProgress: "",
      });
      yield* sql`UPDATE node_claims SET attempt = 3, fencing = '3',
        lease_until = '1970-01-01T00:00:00.000Z'
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'`;

      const round = yield* redispatch.tick;
      assert.deepEqual(round.assigned, []);
      yield* summary.sweepStale;
      const rows = yield* sql<{ readonly stale_reason: string | null }>`
        SELECT stale_reason FROM fleet_summary_rows
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
      `;
      assert.strictEqual(rows[0]?.stale_reason, "redispatch cap reached");
    }),
  ),
);

it.effect("tick 出错：等机器集合被清空，sweep 不再挂等机器", () =>
  withLedger(
    ({ claims, redispatch, summary, sql }) =>
      Effect.gen(function* () {
        // Fill the awaiting set first: coordinator full at cap 1, machine-b busy.
        yield* claims.claim(caller("coordinator"), claimInput("root", "claim-root"));
        yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-child", "root"));
        yield* presence(claims, "machine-b");
        yield* summary.report("machine-a", {
          type: "upsert-task",
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          threadId: "thread-child-a",
          title: "child a",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "",
        });
        yield* expireLease(sql, "child-a");
        yield* claims.claim(caller("machine-b"), claimInput("busy", "claim-busy"));
        yield* presence(claims, "machine-b", 2);
        const waiting = yield* redispatch.tick;
        assert.deepEqual(
          waiting.awaitingMachine.map((entry) => entry.taskId),
          ["child-a"],
        );
        yield* summary.sweepStale;
        const marked = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        assert.strictEqual(marked[0]?.stale_reason, "awaiting machine");

        // Break the round itself: the term read has no table left. The error
        // path must still drop the in-memory marks it can no longer recompute.
        yield* sql`ALTER TABLE fleet_coordinator_terms RENAME TO fleet_coordinator_terms_broken`;
        const outcome = yield* Effect.exit(redispatch.tick);
        assert.strictEqual(outcome._tag, "Failure");

        yield* summary.sweepStale;
        const after = yield* sql<{ readonly stale_reason: string | null }>`
          SELECT stale_reason FROM fleet_summary_rows
          WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
        `;
        assert.notStrictEqual(after[0]?.stale_reason, "awaiting machine");
      }),
    1,
  ),
);

interface RuleCase {
  readonly name: string;
  readonly attempt: number;
  readonly holder: string;
  readonly claimedBy: string;
  readonly status: "working" | "completed" | "failed" | "interrupted" | "cancelled";
  readonly pickedUp: number;
  readonly held?: boolean;
  readonly assigned: boolean;
}

const ruleCases: ReadonlyArray<RuleCase> = [
  {
    name: "P0 原机持有的 working 过期：派，attempt+1",
    attempt: 1,
    holder: "machine-a",
    claimedBy: "machine-a",
    status: "working",
    pickedUp: 0,
    assigned: true,
  },
  {
    name: "R→P0 接手过的派单过期：派",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "working",
    pickedUp: 1,
    assigned: true,
  },
  {
    name: "P1x 派了没人接、过期：不派，留给人",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "working",
    pickedUp: 0,
    assigned: false,
  },
  {
    name: "P1 派了还没接、租约在手：不派",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "working",
    pickedUp: 0,
    held: true,
    assigned: false,
  },
  {
    name: "R 接手了、租约在手：不派",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "working",
    pickedUp: 1,
    held: true,
    assigned: false,
  },
  {
    name: "working 过期、次数到顶：不派",
    attempt: 3,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "working",
    pickedUp: 1,
    assigned: false,
  },
  {
    name: "failed、次数没到顶：派",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "failed",
    pickedUp: 1,
    assigned: true,
  },
  {
    name: "failed、没续过就报了失败：照失败规则派",
    attempt: 2,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "failed",
    pickedUp: 0,
    assigned: true,
  },
  {
    name: "failed、次数到顶：不派",
    attempt: 3,
    holder: "machine-c",
    claimedBy: "redispatch",
    status: "failed",
    pickedUp: 1,
    assigned: false,
  },
  {
    name: "interrupted、第一次：不自动派",
    attempt: 1,
    holder: "machine-a",
    claimedBy: "machine-a",
    status: "interrupted",
    pickedUp: 0,
    assigned: false,
  },
  {
    name: "completed：不派",
    attempt: 1,
    holder: "machine-a",
    claimedBy: "machine-a",
    status: "completed",
    pickedUp: 0,
    assigned: false,
  },
  {
    name: "cancelled：不派",
    attempt: 1,
    holder: "machine-a",
    claimedBy: "machine-a",
    status: "cancelled",
    pickedUp: 0,
    assigned: false,
  },
];

it.effect.each(ruleCases)("重派规则：$name", (row) =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      // The precondition row is preset; the decision under test is the tick's.
      yield* sql`UPDATE node_claims SET attempt = ${row.attempt}, fencing = ${String(row.attempt)},
        holder_environment = ${row.holder}, claimed_by = ${row.claimedBy},
        task_status = ${row.status}, picked_up = ${row.pickedUp},
        lease_until = ${row.held === true ? "2999-01-01T00:00:00.000Z" : "1970-01-01T00:00:00.000Z"}
        WHERE task_id = 'child-a'`;
      const result = yield* redispatch.tick;
      const after = yield* snapshotOf(sql, "child-a");
      if (row.assigned) {
        assert.deepEqual(
          result.assigned.map((entry) => [entry.taskId, entry.environmentId, entry.attempt]),
          [["child-a", "machine-b", row.attempt + 1]],
        );
        assert.strictEqual(after.attempt, row.attempt + 1);
      } else {
        assert.deepEqual(result.assigned, []);
        assert.deepEqual(result.awaitingMachine, []);
        assert.strictEqual(after.attempt, row.attempt);
        assert.strictEqual(after.holder, row.holder);
      }
    }),
  ),
);

it.effect.each([
  { name: "不带 accepts 的老版本心跳", accepts: undefined, assigned: false },
  { name: "声明的是别的仓", accepts: ["other/repo"], assigned: false },
  { name: "声明为空", accepts: [], assigned: false },
  { name: "声明了这个仓（大小写不同）", accepts: ["Example/ONE"], assigned: true },
])("选机只选声明过这个仓的在线机器：$name", (row) =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
      yield* expireLease(sql, "child-a");
      yield* claims.heartbeat("machine-b", {
        sequence: 1,
        leases: [],
        ...(row.accepts === undefined ? {} : { accepts: { repos: row.accepts } }),
      });
      const result = yield* redispatch.tick;
      assert.deepEqual(
        result.assigned.map((entry) => entry.environmentId),
        row.assigned ? ["machine-b"] : [],
      );
      assert.deepEqual(
        result.awaitingMachine.map((entry) => entry.taskId),
        row.assigned ? [] : ["child-a"],
      );
    }),
  ),
);

it.effect("选机：存下的声明读不出就当没声明，声明过但心跳停了也不选", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-a", "root"));
      yield* expireLease(sql, "child-a");
      yield* presence(claims, "machine-b");
      yield* presence(claims, "machine-c");
      yield* sql`UPDATE fleet_environment_heartbeats SET accepts_json = '{"repos":'
        WHERE environment_id = 'machine-b'`;
      yield* TestClock.adjust("91 seconds");
      yield* sql`UPDATE fleet_environment_heartbeats SET last_seen = '2999-01-01T00:00:00.000Z'
        WHERE environment_id = 'machine-b'`;
      const result = yield* redispatch.tick;
      assert.deepEqual(result.assigned, []);
      assert.deepEqual(
        result.awaitingMachine.map((entry) => entry.taskId),
        ["child-a"],
      );
    }),
  ),
);

it.effect("防空转：派出去后目标一直不续，推 10 分钟 attempt 也不再涨", () =>
  withLedger(({ claims, redispatch, sql }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* expireLease(sql, "child-a");
      const first = yield* redispatch.tick;
      assert.strictEqual(first.assigned[0]?.attempt, 2);
      // machine-b stays online and declared but never picks the assignment up.
      for (let round = 0; round < 20; round++) {
        yield* TestClock.adjust("30 seconds");
        yield* presence(claims, "machine-b", round + 2);
        const tick = yield* redispatch.tick;
        assert.deepEqual(tick.assigned, []);
      }
      const row = yield* snapshotOf(sql, "child-a");
      assert.strictEqual(row.attempt, 2);
      assert.strictEqual(row.holder, "machine-b");
    }),
  ),
);

it.effect("协调者重启：指派只看行，新实例给同一台机器的回执和重启前一样", () =>
  withLedger(({ claims, redispatch, sql, filename }) =>
    Effect.gen(function* () {
      yield* seedFamily(claims, ["child-a"]);
      yield* expireLease(sql, "child-a");
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const before = yield* presence(claims, "machine-b", 2);
      assert.deepEqual(
        before.assignments?.map((entry) => [entry.taskId, entry.attempt]),
        [["child-a", 2]],
      );
      const restarted = yield* buildHarness(filename);
      const after = yield* presence(restarted.claims, "machine-b", 3);
      assert.deepEqual(after.assignments, before.assignments);
    }),
  ),
);

// quarantine: #105 a subtask created with no machine free (attempt 0) is skipped by the tick as "assigned but never picked up", so it waits for a manual redispatch even after a machine appears
it.effect.fails("决策 tick：创建时没有电脑接的子任务（attempt 0），电脑出现后自动派出", () =>
  withLedger(({ claims, redispatch, sql, terms }) =>
    Effect.gen(function* () {
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      const created = yield* FleetTasks.create(sql, claims.requireCoordinator, "coordinator", {
        repo: "example/one",
        issue: 7,
        taskId: "child-wait",
        parentTaskId: "root",
        title: "Child",
        message: "do the thing",
      }).pipe(Effect.provideService(CoordinatorTerm.CoordinatorTerm, terms));
      assert.deepEqual(created, { outcome: "created", dispatch: "no-machine" });
      yield* presence(claims, "machine-b");
      const result = yield* redispatch.tick;
      assert.strictEqual(result.assigned.length, 1);
      assert.strictEqual(result.assigned[0]?.taskId, "child-wait");
      assert.strictEqual(result.assigned[0]?.attempt, 1);
    }),
  ),
);
