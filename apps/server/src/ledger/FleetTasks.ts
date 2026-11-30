import {
  ModelSelection,
  type FleetTaskAssignment,
  type FleetTaskSpec,
  type FleetTaskStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** Holder identity of a redispatched attempt. It must differ from every environment id: renewals match holder_environment, and equality would flip them to session scope. */
export const REDISPATCH_HOLDER = "redispatch";

export interface AssignmentRow {
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly claimed_by: string;
  readonly holder_environment: string | null;
  readonly lease_until: string;
  readonly attempt: number;
  readonly fencing: string | null;
  readonly state: string | null;
  readonly parent_task_id: string | null;
  readonly task_status: FleetTaskStatus;
  readonly picked_up: number;
}

// The WHERE clause re-verifies the exact snapshot inside the write
// transaction: a racing round cannot produce a second attempt. The new attempt
// starts unpicked until the machine's first renewal flips picked_up.
export const writeAssignmentAttempt = Effect.fn("FleetTasks.writeAssignmentAttempt")(function* (
  sql: SqlClient.SqlClient,
  row: AssignmentRow,
  target: string,
  nowIso: string,
  leaseUntil: string,
) {
  const attempt = row.attempt + 1;
  const updated = yield* sql<{ readonly attempt: number }>`
    UPDATE node_claims SET
      claimed_by = ${REDISPATCH_HOLDER}, holder_environment = ${target},
      lease_until = ${leaseUntil}, executor = 'fleet', state = 'running',
      fencing = ${String(attempt)}, attempt = ${attempt},
      claim_idempotency_key = ${`redispatch\n${row.repo}\n${row.issue}\n${row.task_id}\n${row.attempt}`},
      renew_idempotency_key = NULL, renew_lease_until = NULL,
      release_idempotency_key = NULL, task_status = 'working', picked_up = 0
    WHERE repo = ${row.repo} AND issue = ${row.issue} AND task_id = ${row.task_id}
      AND attempt = ${row.attempt} AND state IS ${row.state}
      AND claimed_by = ${row.claimed_by}
      AND holder_environment IS ${row.holder_environment}
      AND lease_until = ${row.lease_until}
      AND task_status = ${row.task_status}
      AND parent_task_id IS ${row.parent_task_id}
      AND picked_up = ${row.picked_up}
      AND NOT (state = 'running' AND lease_until > ${nowIso})
    RETURNING attempt
  `;
  return updated[0]?.attempt === attempt ? attempt : null;
});

export interface MachineCandidate {
  readonly environmentId: string;
  /** Repositories this machine declared in `accepts`; unparseable declarations are absent. */
  readonly accepts: ReadonlySet<string> | null;
  readonly load: number;
}

/**
 * Load decides first; on ties a dedicated executor beats the coordinator,
 * which already carries the control plane. Only machines that declared this
 * row's repository are candidates: anything else could never pick the work up.
 */
export const selectMachine = (
  candidates: ReadonlyArray<MachineCandidate>,
  repo: string,
  coordinatorId: string,
  activeLeaseCap: number,
) => {
  const eligible = candidates
    .filter(
      (candidate) =>
        candidate.accepts !== null &&
        candidate.accepts.has(repo) &&
        candidate.load < activeLeaseCap,
    )
    .toSorted(
      (left, right) =>
        left.load - right.load ||
        Number(left.environmentId === coordinatorId) -
          Number(right.environmentId === coordinatorId) ||
        left.environmentId.localeCompare(right.environmentId),
    );
  return eligible[0]?.environmentId;
};

interface AssignmentQueryRow {
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly parent_task_id: string | null;
  readonly attempt: number;
  readonly fencing: string | null;
  readonly lease_until: string;
  readonly spec_parent_task_id: string | null;
  readonly spec_title: string | null;
  readonly spec_message: string | null;
  readonly spec_model_selection_json: string | null;
}

const decodeModelSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

/**
 * The assignments one heartbeat receipt carries, computed from the live rows:
 * unpicked redispatch attempts this machine holds. Renewals inside the same
 * transaction already flipped picked_up, so the receipt answers what is still
 * outstanding right now, never a queue the coordinator must remember.
 */
export const assignmentsFor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
  nowIso: string,
  renewing: ReadonlyArray<{
    readonly repo: string;
    readonly issue: number;
    readonly taskId: string;
    readonly attempt: number;
  }>,
) {
  const rows = yield* sql<AssignmentQueryRow>`
    SELECT claim.repo, claim.issue, claim.task_id, claim.parent_task_id, claim.attempt,
      claim.fencing, claim.lease_until,
      spec.parent_task_id AS spec_parent_task_id, spec.title AS spec_title,
      spec.message AS spec_message, spec.model_selection_json AS spec_model_selection_json
    FROM node_claims AS claim
    LEFT JOIN fleet_task_specs AS spec
      ON spec.repo = claim.repo AND spec.issue = claim.issue AND spec.task_id = claim.task_id
    WHERE claim.holder_environment = ${environmentId}
      AND claim.claimed_by = ${REDISPATCH_HOLDER}
      AND claim.state = 'running'
      AND claim.lease_until > ${nowIso}
      AND claim.picked_up = 0
      AND claim.task_status = 'working'
    ORDER BY claim.repo, claim.issue, claim.task_id
  `;
  const renewingKeys = new Set(
    renewing.map((lease) => `${lease.repo}\n${lease.issue}\n${lease.taskId}\n${lease.attempt}`),
  );
  const assignments: Array<FleetTaskAssignment> = [];
  for (const row of rows) {
    if (renewingKeys.has(`${row.repo}\n${row.issue}\n${row.task_id}\n${row.attempt}`)) continue;
    const spec: FleetTaskSpec | undefined =
      row.spec_title === null || row.spec_message === null
        ? undefined
        : (() => {
            const modelSelection =
              row.spec_model_selection_json === null
                ? Option.none()
                : decodeModelSelection(row.spec_model_selection_json);
            return {
              title: row.spec_title,
              message: row.spec_message,
              ...(Option.isSome(modelSelection) ? { modelSelection: modelSelection.value } : {}),
            };
          })();
    assignments.push({
      repo: row.repo,
      issue: row.issue,
      taskId: row.task_id,
      ...(row.parent_task_id === null ? {} : { parentTaskId: row.parent_task_id }),
      attempt: row.attempt,
      fencing: row.fencing ?? String(row.attempt),
      leaseUntil: row.lease_until,
      ...(spec === undefined ? {} : { spec }),
    });
  }
  return assignments;
});
