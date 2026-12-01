import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/** The work payload of one subtask, stored by the coordinator in `fleet_task_specs`. */
export const FleetTaskSpec = Schema.Struct({
  title: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
});
export type FleetTaskSpec = typeof FleetTaskSpec.Type;

/**
 * A subtask the coordinator assigned to the receiving machine that it has not
 * picked up yet. Derived from the live claim row on every heartbeat, so a lost
 * or repeated receipt answers the same set. `spec` is absent until one is stored.
 */
export const FleetTaskAssignment = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
  leaseUntil: Schema.String,
  spec: Schema.optional(FleetTaskSpec),
});
export type FleetTaskAssignment = typeof FleetTaskAssignment.Type;

/** What a coordinator session sends to register one subtask under an existing parent. */
export const FleetTaskCreateInput = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
  parentTaskId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
});
export type FleetTaskCreateInput = typeof FleetTaskCreateInput.Type;

export const FleetTaskCreateRefusal = Schema.Literals([
  "invalid-task-id",
  "invalid-spec",
  "not-coordinator",
  "parent-not-found",
  "parent-ended",
  "task-exists",
  "spec-mismatch",
]);
export type FleetTaskCreateRefusal = typeof FleetTaskCreateRefusal.Type;

/** Where the first attempt landed; an idempotent repeat reports the row as it stands now. */
const FleetTaskCreateDispatch = Schema.Union([
  Schema.Struct({
    dispatch: Schema.Literal("assigned"),
    environmentId: TrimmedNonEmptyString,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({ dispatch: Schema.Literal("no-machine") }),
]);
export type FleetTaskCreateDispatch = typeof FleetTaskCreateDispatch.Type;

/**
 * `created` wrote the spec and the attempt-0 row; `existing` found the same
 * key with the same message and wrote nothing. `refused` writes nothing.
 */
export const FleetTaskCreateResult = Schema.Union([
  ...FleetTaskCreateDispatch.members.map((member) =>
    member.mapFields((fields) => ({ outcome: Schema.Literal("created"), ...fields })),
  ),
  ...FleetTaskCreateDispatch.members.map((member) =>
    member.mapFields((fields) => ({ outcome: Schema.Literal("existing"), ...fields })),
  ),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: FleetTaskCreateRefusal,
  }),
]);
export type FleetTaskCreateResult = typeof FleetTaskCreateResult.Type;

/**
 * What a coordinator session sends to stop one subtask. `expectedAttempt` is
 * the compare-and-set guard: a stale repeat never touches a newer attempt.
 * The control RPC takes the same input, re-exported as `FleetTaskControlInput`.
 */
export const FleetTaskStopInput = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
  expectedAttempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type FleetTaskStopInput = typeof FleetTaskStopInput.Type;

/** Same compare-and-set input as a stop, for handing the subtask to a machine again. */
export const FleetTaskRedispatchInput = FleetTaskStopInput;
export type FleetTaskRedispatchInput = typeof FleetTaskRedispatchInput.Type;
