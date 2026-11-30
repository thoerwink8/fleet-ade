import { type FleetTaskAssignment, FleetTaskSpec } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeSpec = Schema.encodeSync(Schema.fromJsonString(FleetTaskSpec));
const decodeSpec = Schema.decodeUnknownOption(Schema.fromJsonString(FleetTaskSpec));

/**
 * One subtask assignment this machine was handed in a heartbeat receipt and has
 * not picked up yet. The row is only a record: nothing here starts work, and a
 * repeated or lost receipt upserts the same `(repo, issue, task_id)` key, so the
 * newest attempt replaces its predecessors and an older one never replaces it.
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
  readonly receivedAt: string;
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
      received_at TEXT NOT NULL,
      PRIMARY KEY (repo, issue, task_id)
    )
  `;
});

/**
 * Attempts only grow for one claim row, so the upsert is idempotent: the same or a
 * newer attempt replaces the row, and a receipt that arrives late for an older
 * attempt leaves the newer record alone.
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
      spec_json, received_at
    )
    VALUES (
      ${coordinator}, ${assignment.repo}, ${assignment.issue}, ${assignment.taskId},
      ${assignment.parentTaskId ?? null}, ${assignment.attempt}, ${assignment.fencing},
      ${assignment.leaseUntil},
      ${assignment.spec === undefined ? null : encodeSpec(assignment.spec)}, ${receivedAt}
    )
    ON CONFLICT(repo, issue, task_id) DO UPDATE SET
      coordinator = excluded.coordinator,
      parent_task_id = excluded.parent_task_id,
      attempt = excluded.attempt,
      fencing = excluded.fencing,
      lease_until = excluded.lease_until,
      spec_json = excluded.spec_json,
      received_at = excluded.received_at
    WHERE excluded.attempt >= fleet_task_pickups.attempt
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
  readonly received_at: string;
}

export const list = Effect.fn("FleetTaskPickups.list")(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<PickupRow>`
    SELECT coordinator, repo, issue, task_id, parent_task_id, attempt, fencing, lease_until,
      spec_json, received_at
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
      receivedAt: row.received_at,
    });
  }
  return pickups;
});
