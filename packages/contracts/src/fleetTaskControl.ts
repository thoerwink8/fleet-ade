import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FleetTaskStatus } from "./fleetClaims.ts";

/** Names one attempt of one subtask. Stop and redispatch both compare `expectedAttempt` so a stale click never touches a newer attempt. */
export const FleetTaskControlInput = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
  expectedAttempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type FleetTaskControlInput = typeof FleetTaskControlInput.Type;

/** The claim row as the caller needs to see it after the decision. */
export const FleetTaskControlClaim = Schema.Struct({
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  taskStatus: FleetTaskStatus,
  state: Schema.optional(Schema.String),
  holderEnvironment: Schema.optional(Schema.String),
  leaseUntil: Schema.String,
});
export type FleetTaskControlClaim = typeof FleetTaskControlClaim.Type;

export const FleetTaskControlRefusal = Schema.Literals([
  "still-running",
  "completed",
  "parent-ended",
  "not-coordinator",
  "no-machine",
  "not-subtask",
]);
export type FleetTaskControlRefusal = typeof FleetTaskControlRefusal.Type;

/**
 * `done` took effect now; `already` means the row was already past this
 * request (same result reached, or a newer attempt exists), so repeating it
 * changes nothing. `claim` is absent only when no such row exists or this
 * machine may not read as coordinator.
 */
export const FleetTaskControlResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("done"),
    claim: FleetTaskControlClaim,
  }),
  Schema.Struct({
    outcome: Schema.Literal("already"),
    claim: FleetTaskControlClaim,
  }),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: FleetTaskControlRefusal,
    claim: Schema.optional(FleetTaskControlClaim),
  }),
]);
export type FleetTaskControlResult = typeof FleetTaskControlResult.Type;
