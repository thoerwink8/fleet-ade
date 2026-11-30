import {
  FleetHeartbeatAccepts,
  type FleetTaskAssignment,
  type FleetTaskSpec,
  ModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** Holder identity of a redispatched attempt. It must differ from every environment id: renewals match holder_environment, and equality would flip them to session scope. */
export const REDISPATCH_HOLDER = "redispatch";

export const encodeAccepts = Schema.encodeSync(Schema.fromJsonString(FleetHeartbeatAccepts));
const decodeAccepts = Schema.decodeUnknownOption(Schema.fromJsonString(FleetHeartbeatAccepts));

/** A stored declaration that does not parse accepts nothing rather than everything. */
export const parseAccepts = (json: string | null) =>
  json === null ? undefined : Option.getOrUndefined(decodeAccepts(json));
const decodeModelSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

/** Repositories are registered case-insensitively, so a declaration matches the same way. */
export const acceptsRepo = (accepts: FleetHeartbeatAccepts | undefined, repo: string) =>
  accepts !== undefined &&
  accepts.repos.some((declared) => declared.toLowerCase() === repo.toLowerCase());

interface AssignmentQueryRow {
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly parent_task_id: string | null;
  readonly attempt: number;
  readonly fencing: string | null;
  readonly lease_until: string;
  readonly spec_title: string | null;
  readonly spec_message: string | null;
  readonly spec_model_selection_json: string | null;
}

/**
 * Unpicked redispatch attempts this machine holds for repositories it declared,
 * read from the live rows inside the caller's transaction. Nothing is queued,
 * so a lost or repeated receipt and a coordinator restart answer the same set.
 */
export const assignmentsFor = Effect.fn("FleetTasks.assignmentsFor")(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
  accepts: FleetHeartbeatAccepts,
  nowIso: string,
) {
  const rows = yield* sql<AssignmentQueryRow>`
    SELECT claim.repo, claim.issue, claim.task_id, claim.parent_task_id, claim.attempt,
      claim.fencing, claim.lease_until, spec.title AS spec_title, spec.message AS spec_message,
      spec.model_selection_json AS spec_model_selection_json
    FROM node_claims AS claim
    LEFT JOIN fleet_task_specs AS spec
      ON spec.repo = claim.repo AND spec.issue = claim.issue AND spec.task_id = claim.task_id
    WHERE claim.holder_environment = ${environmentId}
      AND claim.claimed_by = ${REDISPATCH_HOLDER}
      AND claim.state = 'running' AND claim.lease_until > ${nowIso}
      AND claim.picked_up = 0 AND claim.task_status = 'working'
    ORDER BY claim.repo, claim.issue, claim.task_id
  `;
  const assignments: Array<FleetTaskAssignment> = [];
  for (const row of rows) {
    if (!acceptsRepo(accepts, row.repo)) continue;
    let spec: FleetTaskSpec | undefined;
    if (row.spec_title !== null && row.spec_message !== null) {
      const modelSelection =
        row.spec_model_selection_json === null
          ? Option.some(undefined)
          : decodeModelSelection(row.spec_model_selection_json);
      if (Option.isNone(modelSelection)) {
        // Running the work on a default model would be a silent wrong answer.
        yield* Effect.logWarning("fleet.assignment.spec-unreadable", {
          repo: row.repo,
          issue: row.issue,
          taskId: row.task_id,
        });
      } else {
        spec = {
          title: row.spec_title,
          message: row.spec_message,
          ...(modelSelection.value === undefined ? {} : { modelSelection: modelSelection.value }),
        };
      }
    }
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
