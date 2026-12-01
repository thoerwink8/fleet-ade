import {
  FLEET_AWAITING_MACHINE_ID,
  FleetHeartbeatAccepts,
  type FleetClaimsError,
  type FleetTaskAssignment,
  type FleetTaskSpec,
  type FleetTaskStatus,
  ModelSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";

/** Holder identity of a redispatched attempt. It must differ from every environment id: renewals match holder_environment, and equality would flip them to session scope. */
export const REDISPATCH_HOLDER = "redispatch";

export const encodeAccepts = Schema.encodeSync(Schema.fromJsonString(FleetHeartbeatAccepts));
const decodeAccepts = Schema.decodeUnknownOption(Schema.fromJsonString(FleetHeartbeatAccepts));

/** A stored declaration that does not parse accepts nothing rather than everything. */
const parseAccepts = (json: string | null) =>
  json === null ? undefined : Option.getOrUndefined(decodeAccepts(json));
const decodeModelSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

/** Repositories are registered case-insensitively, so a declaration matches the same way. */
export const acceptsRepo = (accepts: FleetHeartbeatAccepts | undefined, repo: string) =>
  accepts !== undefined &&
  accepts.repos.some((declared) => declared.toLowerCase() === repo.toLowerCase());

/** Mirrors the lease write side: a heartbeat older than this means the machine is gone. */
const ENVIRONMENT_ONLINE_TTL_MS = 90_000;
/** Active leases one machine may hold before assignment treats it as full. */
export const MACHINE_ACTIVE_LEASE_CAP = 4;
/** A freshly assigned attempt gets this lease before the target machine starts renewing it. */
const ASSIGNMENT_LEASE_TTL_MS = 90_000;

/** Every column of one `node_claims` row, so the write guard can compare the snapshot in full. */
export interface ClaimRow {
  readonly fleet_id: string;
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly claimed_by: string;
  readonly holder_environment: string | null;
  readonly lease_until: string;
  readonly executor: string | null;
  readonly state: string | null;
  readonly fencing: string | null;
  readonly attempt: number;
  readonly claim_idempotency_key: string | null;
  readonly renew_idempotency_key: string | null;
  readonly renew_lease_until: string | null;
  readonly release_idempotency_key: string | null;
  readonly parent_task_id: string | null;
  readonly task_status: FleetTaskStatus;
  readonly picked_up: number;
}

/**
 * The synthesized row key of a subtask nobody could take. It must never be a
 * real environment id: the waiting row can then never collide with a reported
 * one, and the tombstone after assignment removes exactly the waiting row.
 */
export const AWAITING_MACHINE_HOLDER = FLEET_AWAITING_MACHINE_ID;

/**
 * The environment whose synthesized board row a new attempt of `row` replaces,
 * if the board shows one: the rows `FleetSummary` synthesizes are exactly an
 * unpicked assignment and a failed or interrupted one. A row nobody could take
 * is keyed by `AWAITING_MACHINE_HOLDER`, not by any machine.
 */
export const synthesizedHolder = (row: ClaimRow): string | undefined =>
  row.claimed_by === REDISPATCH_HOLDER &&
  (row.picked_up === 0 || row.task_status === "failed" || row.task_status === "interrupted")
    ? (row.holder_environment ?? AWAITING_MACHINE_HOLDER)
    : undefined;

/**
 * Write one new attempt over the snapshot. The WHERE clause re-verifies every
 * column of the row inside the write transaction, so a racing write of any
 * kind — even one invisible to the decision rules — cannot be overwritten;
 * a still-held lease is never assigned over.
 */
export const writeAssignmentAttempt = Effect.fn("FleetTasks.writeAssignmentAttempt")(function* (
  sql: SqlClient.SqlClient,
  row: ClaimRow,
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
      release_idempotency_key = NULL, task_status = 'working', picked_up = 0, pickup_failure = NULL
    WHERE repo = ${row.repo} AND issue = ${row.issue} AND task_id = ${row.task_id}
      AND attempt = ${row.attempt} AND state IS ${row.state}
      AND claimed_by = ${row.claimed_by}
      AND holder_environment IS ${row.holder_environment}
      AND lease_until = ${row.lease_until}
      AND task_status = ${row.task_status}
      AND parent_task_id IS ${row.parent_task_id}
      AND fencing IS ${row.fencing} AND picked_up = ${row.picked_up}
      AND fleet_id = ${row.fleet_id} AND executor IS ${row.executor}
      AND claim_idempotency_key IS ${row.claim_idempotency_key}
      AND renew_idempotency_key IS ${row.renew_idempotency_key}
      AND renew_lease_until IS ${row.renew_lease_until}
      AND release_idempotency_key IS ${row.release_idempotency_key}
      AND NOT (state = 'running' AND lease_until > ${nowIso})
    RETURNING attempt
  `;
  return updated[0]?.attempt === attempt ? attempt : null;
});

/**
 * The one coordinator-side dispatch entry shared by the automatic round, task
 * creation, and manual redispatch. It must compose inside the caller's
 * transaction: selection reads in-transaction writes, so assignments the
 * caller already made this round count toward load immediately.
 */
export const assign = Effect.fn("FleetTasks.assign")(function* (
  sql: SqlClient.SqlClient,
  requireCoordinator: Effect.Effect<void, FleetClaimsError>,
  fleetId: string,
  row: ClaimRow,
  input: {
    readonly target?: string;
    readonly activeLeaseCap: number;
  },
) {
  yield* requireCoordinator;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const heartbeatCutoff = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - ENVIRONMENT_ONLINE_TTL_MS),
  );
  const heartbeats = yield* sql<{
    readonly environment_id: string;
    readonly accepts_json: string | null;
  }>`
    SELECT environment_id, accepts_json FROM fleet_environment_heartbeats
    WHERE last_seen > ${heartbeatCutoff}
  `;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const loads = new Map<string, number>();
  for (const lease of yield* sql<{
    readonly holder_environment: string;
  }>`
    SELECT holder_environment FROM node_claims
    WHERE holder_environment IS NOT NULL AND state = 'running' AND lease_until > ${nowIso}
  `) {
    loads.set(lease.holder_environment, (loads.get(lease.holder_environment) ?? 0) + 1);
  }
  // Load decides first; on ties a dedicated executor beats the coordinator,
  // which already carries the control plane.
  const candidates = heartbeats
    .map((heartbeat) => ({
      environmentId: heartbeat.environment_id,
      accepts: parseAccepts(heartbeat.accepts_json),
    }))
    .filter(
      (machine) =>
        acceptsRepo(machine.accepts, row.repo) &&
        (input.target === undefined || machine.environmentId === input.target),
    )
    .map(({ environmentId }) => ({ environmentId, load: loads.get(environmentId) ?? 0 }))
    .filter((candidate) => candidate.load < input.activeLeaseCap)
    .toSorted(
      (left, right) =>
        left.load - right.load ||
        Number(left.environmentId === fleetId) - Number(right.environmentId === fleetId) ||
        left.environmentId.localeCompare(right.environmentId),
    );
  const target = candidates[0]?.environmentId;
  if (target === undefined) return { outcome: "no-machine" } as const;
  const leaseUntil = DateTime.formatIso(DateTime.makeUnsafe(nowMs + ASSIGNMENT_LEASE_TTL_MS));
  const attempt = yield* writeAssignmentAttempt(sql, row, target, nowIso, leaseUntil);
  if (attempt === null) return { outcome: "stale" } as const;
  return { outcome: "assigned", environmentId: target, attempt } as const;
});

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

/** Same pattern the claim ledger documents for task ids; a stricter subset is safe on both sides. */
const TASK_ID = /^[a-z0-9-]{1,40}$/;
const encodeModelSelection = Schema.encodeSync(Schema.fromJsonString(ModelSelection));

/** Server-side input of `create`; the wire contract is a later slice. */
export interface FleetTaskCreateInput {
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly parentTaskId: string;
  readonly title: string;
  readonly message: string;
  readonly modelSelection?: ModelSelection | undefined;
  readonly activeLeaseCap?: number;
}

export type FleetTaskCreateRefusal =
  | "invalid-task-id"
  | "invalid-spec"
  | "not-coordinator"
  | "parent-not-found"
  | "parent-ended"
  | "task-exists"
  | "spec-mismatch";

/** What the first call did; an idempotent hit reports the row as it stands now. */
export type FleetTaskCreateState =
  | { readonly dispatch: "assigned"; readonly environmentId: string; readonly attempt: number }
  | { readonly dispatch: "no-machine" };

export type FleetTaskCreateResult =
  | ({ readonly outcome: "created" } & FleetTaskCreateState)
  | ({ readonly outcome: "existing" } & FleetTaskCreateState)
  | { readonly outcome: "refused"; readonly reason: FleetTaskCreateRefusal };

const refused = (reason: FleetTaskCreateRefusal) => ({ outcome: "refused", reason }) as const;

const isTerminal = (status: FleetTaskStatus) => status === "completed" || status === "cancelled";

/**
 * Store the spec, insert attempt 0 and `assign` it in one transaction. The
 * (repo, issue, taskId) key is the idempotency key: same message returns the
 * stored state, a different message writes nothing.
 */
export const create = Effect.fn("FleetTasks.create")(function* (
  sql: SqlClient.SqlClient,
  requireCoordinator: Effect.Effect<void, FleetClaimsError>,
  fleetId: string,
  input: FleetTaskCreateInput,
) {
  if (!TASK_ID.test(input.taskId)) return refused("invalid-task-id");
  if (input.title.trim() === "" || input.message.trim() === "") return refused("invalid-spec");
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Term 0 means nobody holds the fleet, which `requireCoordinator` lets through.
      const snapshot = yield* terms.read(CoordinatorTerm.FLEET_TERM_KEY);
      if (snapshot.term === 0) return refused("not-coordinator");
      const coordinator = yield* requireCoordinator.pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason === "not-coordinator",
          () => Effect.succeed(false),
        ),
      );
      if (!coordinator) return refused("not-coordinator");

      const rows = yield* sql<ClaimRow>`
        SELECT * FROM node_claims WHERE lower(repo) = lower(${input.repo}) AND issue = ${input.issue}
      `;
      const byTask = new Map(rows.map((row) => [row.task_id, row]));
      const parent = byTask.get(input.parentTaskId);
      if (parent === undefined) return refused("parent-not-found");
      const repo = parent.repo;

      const existing = (yield* sql<{ readonly message: string }>`
        SELECT message FROM fleet_task_specs
        WHERE repo = ${repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      `)[0];
      const current = byTask.get(input.taskId);
      if (existing !== undefined) {
        if (existing.message !== input.message) return refused("spec-mismatch");
        if (current === undefined) return refused("task-exists");
        return {
          outcome: "existing",
          ...(current.holder_environment !== null && current.attempt > 0
            ? {
                dispatch: "assigned",
                environmentId: current.holder_environment,
                attempt: current.attempt,
              }
            : { dispatch: "no-machine" }),
        } as FleetTaskCreateResult;
      }
      if (current !== undefined) return refused("task-exists");

      // The new task would hang off an ended line: a missing, finished or cyclic ancestor.
      const visited = new Set<string>();
      for (
        let ancestor: ClaimRow | undefined = parent;
        ancestor !== undefined;
        ancestor =
          ancestor.parent_task_id === null ? undefined : byTask.get(ancestor.parent_task_id)
      ) {
        if (isTerminal(ancestor.task_status) || visited.has(ancestor.task_id)) {
          return refused("parent-ended");
        }
        visited.add(ancestor.task_id);
        if (ancestor.parent_task_id !== null && !byTask.has(ancestor.parent_task_id)) {
          return refused("parent-ended");
        }
      }

      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO fleet_task_specs (
          repo, issue, task_id, parent_task_id, title, message, model_selection_json, created_at
        ) VALUES (
          ${repo}, ${input.issue}, ${input.taskId}, ${input.parentTaskId}, ${input.title},
          ${input.message},
          ${input.modelSelection === undefined ? null : encodeModelSelection(input.modelSelection)},
          ${createdAt}
        )
      `;
      yield* sql`
        INSERT INTO node_claims (
          fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
          state, fencing, attempt, claim_idempotency_key, renew_idempotency_key,
          renew_lease_until, release_idempotency_key, parent_task_id, task_status, picked_up
        ) VALUES (
          ${fleetId}, ${repo}, ${input.issue}, ${input.taskId}, ${REDISPATCH_HOLDER}, NULL,
          '1970-01-01T00:00:00.000Z', 'fleet', 'released', '0', 0, NULL, NULL, NULL, NULL,
          ${input.parentTaskId}, 'working', 0
        )
      `;
      const attemptZero = (yield* sql<ClaimRow>`
        SELECT * FROM node_claims
        WHERE repo = ${repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
      `)[0]!;
      const assigned = yield* assign(sql, requireCoordinator, fleetId, attemptZero, {
        activeLeaseCap: input.activeLeaseCap ?? MACHINE_ACTIVE_LEASE_CAP,
      });
      if (assigned.outcome === "assigned") {
        return {
          outcome: "created",
          dispatch: "assigned",
          environmentId: assigned.environmentId,
          attempt: assigned.attempt,
        } as FleetTaskCreateResult;
      }
      // A stale snapshot cannot happen inside the transaction that just inserted
      // the row; treat it like waiting for a machine rather than inventing a state.
      return { outcome: "created", dispatch: "no-machine" } as FleetTaskCreateResult;
    }),
  );
});
