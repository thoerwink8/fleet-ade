import { type FleetTaskAssignment, FleetTaskSpec } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeSpec = Schema.encodeSync(Schema.fromJsonString(FleetTaskSpec));
const decodeSpec = Schema.decodeUnknownOption(Schema.fromJsonString(FleetTaskSpec));

/**
 * One subtask assignment this machine was handed in a heartbeat receipt, plus the
 * executor's progress on it. A newer attempt may replace the row while the
 * executor still has a session open for the older attempt, so the bump copies
 * the opened thread into `previous_thread_id` for the stop side.
 */
export interface FleetTaskPickup {
  readonly coordinator: string;
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly attempt: number;
  readonly fencing: string;
  readonly leaseUntil: string;
  readonly spec: FleetTaskSpec | null;
  readonly phase:
    | "accepted"
    | "opened"
    | "reporting-failed"
    | "reporting-interrupted"
    | "stopped"
    | "lost";
  readonly threadId: string | null;
  readonly previousThreadId: string | null;
  readonly tries: number;
  readonly reason: string | null;
  readonly receivedAt: string;
  readonly updatedAt: string;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fleet_task_pickups (
      coordinator TEXT NOT NULL,
      repo TEXT NOT NULL,
      issue INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      parent_task_id TEXT,
      attempt INTEGER NOT NULL,
      fencing TEXT NOT NULL,
      lease_until TEXT NOT NULL,
      spec_json TEXT,
      phase TEXT NOT NULL DEFAULT 'accepted',
      thread_id TEXT,
      previous_thread_id TEXT,
      tries INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      received_at TEXT NOT NULL,
      updated_at TEXT,
      PRIMARY KEY (repo, issue, task_id)
    )
  `;
  const columns = (yield* sql`PRAGMA table_info(fleet_task_pickups)`) as readonly {
    readonly name: string;
  }[];
  // Additive-only migration: existing rows keep every value they already had.
  if (!columns.some((column) => column.name === "phase")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN phase TEXT NOT NULL DEFAULT 'accepted'`;
  }
  if (!columns.some((column) => column.name === "thread_id")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN thread_id TEXT`;
  }
  if (!columns.some((column) => column.name === "previous_thread_id")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN previous_thread_id TEXT`;
  }
  if (!columns.some((column) => column.name === "tries")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN tries INTEGER NOT NULL DEFAULT 0`;
  }
  if (!columns.some((column) => column.name === "reason")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN reason TEXT`;
  }
  if (!columns.some((column) => column.name === "updated_at")) {
    yield* sql`ALTER TABLE fleet_task_pickups ADD COLUMN updated_at TEXT`;
  }
  yield* sql`UPDATE fleet_task_pickups SET updated_at = received_at WHERE updated_at IS NULL`;
});

/**
 * Attempts only grow for one claim row, so the upsert is idempotent: a repeated
 * receipt of the attempt in progress refreshes the lease and spec but leaves the
 * phase alone. A strictly newer attempt re-arms the row and rolls the opened
 * thread over into `previous_thread_id`; a late receipt writes nothing.
 */
export const record = Effect.fn("FleetTaskPickups.record")(function* (
  sql: SqlClient.SqlClient,
  coordinator: string,
  assignment: FleetTaskAssignment,
) {
  const receivedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO fleet_task_pickups (
      coordinator, repo, issue, task_id, parent_task_id, attempt, fencing, lease_until,
      spec_json, received_at, updated_at
    )
    VALUES (
      ${coordinator}, ${assignment.repo}, ${assignment.issue}, ${assignment.taskId},
      ${assignment.parentTaskId ?? null}, ${assignment.attempt}, ${assignment.fencing},
      ${assignment.leaseUntil},
      ${assignment.spec === undefined ? null : encodeSpec(assignment.spec)}, ${receivedAt},
      ${receivedAt}
    )
    ON CONFLICT(repo, issue, task_id) DO UPDATE SET
      coordinator = excluded.coordinator,
      parent_task_id = excluded.parent_task_id,
      attempt = excluded.attempt,
      fencing = excluded.fencing,
      lease_until = excluded.lease_until,
      spec_json = excluded.spec_json,
      received_at = excluded.received_at,
      updated_at = excluded.received_at,
      phase = CASE WHEN excluded.attempt > attempt THEN 'accepted' ELSE phase END,
      thread_id = CASE WHEN excluded.attempt > attempt THEN NULL ELSE thread_id END,
      previous_thread_id = CASE WHEN excluded.attempt > attempt
        THEN COALESCE(thread_id, previous_thread_id) ELSE previous_thread_id END,
      tries = CASE WHEN excluded.attempt > attempt THEN 0 ELSE tries END,
      reason = CASE WHEN excluded.attempt > attempt THEN NULL ELSE reason END
    WHERE excluded.attempt >= fleet_task_pickups.attempt
  `;
});

/**
 * The executor opened this attempt's session. The attempt equality in WHERE keeps
 * a slow pickup from marking a newer attempt's row with the old thread id; nothing
 * matches in that case and the new attempt stays accepted for its own pickup.
 */
export const markOpened = Effect.fn("FleetTaskPickups.markOpened")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
    readonly threadId: string;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql`
    UPDATE fleet_task_pickups SET
      phase = 'opened', thread_id = ${input.threadId}, updated_at = ${updatedAt}
    WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      AND attempt = ${input.attempt} AND phase = 'accepted'
    RETURNING thread_id
  `;
  return rows.length > 0;
});

/**
 * A lease loss stops the session while it still accepted or opened work. Rows
 * already terminal or reporting stay untouched: the reporting flow owns their
 * final phase, and a terminal row never re-arms.
 */
export const markStopped = Effect.fn("FleetTaskPickups.markStopped")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
    readonly reason: string;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql`
    UPDATE fleet_task_pickups SET phase = 'stopped', reason = ${input.reason}, updated_at = ${updatedAt}
    WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      AND attempt = ${input.attempt} AND phase IN ('accepted', 'opened')
    RETURNING thread_id
  `;
  return rows.length > 0;
});

/** The superseded session is stopped and untracked, so nothing references it anymore. */
export const clearPreviousThread = Effect.fn("FleetTaskPickups.clearPreviousThread")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
    readonly threadId: string;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE fleet_task_pickups SET previous_thread_id = NULL, updated_at = ${updatedAt}
    WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      AND attempt = ${input.attempt} AND previous_thread_id = ${input.threadId}
  `;
});

/**
 * One failed pickup round counted against this attempt, reason overwritten by the
 * newest failure. Rows past this attempt or already opened ignore the write.
 */
export const recordRetry = Effect.fn("FleetTaskPickups.recordRetry")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
    readonly reason: string;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE fleet_task_pickups SET
      tries = tries + 1, reason = ${input.reason}, updated_at = ${updatedAt}
    WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      AND attempt = ${input.attempt} AND phase = 'accepted'
  `;
});

export const setPhase = Effect.fn("FleetTaskPickups.setPhase")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
    readonly phase: "reporting-failed" | "reporting-interrupted" | "stopped" | "lost";
    readonly reason: string;
    readonly incrementTries?: boolean;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE fleet_task_pickups SET phase = ${input.phase}, reason = ${input.reason},
      tries = tries + ${input.incrementTries ? 1 : 0}, updated_at = ${updatedAt}
    WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      AND attempt = ${input.attempt}
  `;
});

interface PickupRow {
  readonly coordinator: string;
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly parent_task_id: string | null;
  readonly attempt: number;
  readonly fencing: string;
  readonly lease_until: string;
  readonly spec_json: string | null;
  readonly phase: string;
  readonly thread_id: string | null;
  readonly previous_thread_id: string | null;
  readonly tries: number;
  readonly reason: string | null;
  readonly received_at: string;
  readonly updated_at: string;
}

export const list = Effect.fn("FleetTaskPickups.list")(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<PickupRow>`
    SELECT coordinator, repo, issue, task_id, parent_task_id, attempt, fencing, lease_until,
      spec_json, phase, thread_id, previous_thread_id, tries, reason, received_at, updated_at
    FROM fleet_task_pickups
    ORDER BY repo, issue, task_id
  `;
  const pickups: Array<FleetTaskPickup> = [];
  for (const row of rows) {
    let spec: FleetTaskPickup["spec"] = null;
    if (row.spec_json !== null) {
      const decoded = decodeSpec(row.spec_json);
      if (Option.isNone(decoded)) {
        // A spec that does not parse stays null rather than silently running
        // the pickup on a default payload.
        yield* Effect.logWarning("fleet.pickup.spec-unreadable", {
          repo: row.repo,
          issue: row.issue,
          taskId: row.task_id,
        });
      } else {
        spec = decoded.value;
      }
    }
    pickups.push({
      coordinator: row.coordinator,
      repo: row.repo,
      issue: row.issue,
      taskId: row.task_id,
      parentTaskId: row.parent_task_id,
      attempt: row.attempt,
      fencing: row.fencing,
      leaseUntil: row.lease_until,
      spec,
      phase:
        row.phase === "opened" ||
        row.phase === "reporting-failed" ||
        row.phase === "reporting-interrupted" ||
        row.phase === "stopped" ||
        row.phase === "lost"
          ? row.phase
          : "accepted",
      threadId: row.thread_id,
      previousThreadId: row.previous_thread_id,
      tries: row.tries,
      reason: row.reason,
      receivedAt: row.received_at,
      updatedAt: row.updated_at,
    });
  }
  return pickups;
});
