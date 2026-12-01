import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FleetTaskAssignment } from "./fleetTasks.ts";

export const FleetTaskStatus = Schema.Literals([
  "working",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
export type FleetTaskStatus = typeof FleetTaskStatus.Type;

/**
 * Attempts a failed or interrupted subtask may go through before the fleet
 * stops redispatching it. Counts total attempts, not failures: offline
 * takeovers spend from the same budget.
 */
export const FLEET_TASK_ATTEMPT_CAP = 3;

export const FleetClaimKey = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
});
export type FleetClaimKey = typeof FleetClaimKey.Type;

export const FleetClaim = Schema.Struct({
  fleetId: TrimmedNonEmptyString,
  ...FleetClaimKey.fields,
  holder: TrimmedNonEmptyString,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
  leaseUntil: Schema.String,
  holderEnvironment: Schema.optional(TrimmedNonEmptyString),
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(FleetTaskStatus),
});
export type FleetClaim = typeof FleetClaim.Type;

export const FleetClaimClaimInput = Schema.Struct({
  ...FleetClaimKey.fields,
  idempotencyKey: TrimmedNonEmptyString,
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
});
export type FleetClaimClaimInput = typeof FleetClaimClaimInput.Type;

export const FleetClaimLeaseInput = Schema.Struct({
  ...FleetClaimKey.fields,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
  idempotencyKey: TrimmedNonEmptyString,
});
export type FleetClaimLeaseInput = typeof FleetClaimLeaseInput.Type;

export const FleetClaimClaimResult = Schema.Struct({
  outcome: Schema.Literals(["claimed", "already-held", "stale", "already-completed"]),
  claim: Schema.NullOr(FleetClaim),
});
export type FleetClaimClaimResult = typeof FleetClaimClaimResult.Type;

export const FleetClaimLeaseResult = Schema.Struct({
  outcome: Schema.Literals(["renewed", "released", "stale"]),
  claim: Schema.NullOr(FleetClaim),
});
export type FleetClaimLeaseResult = typeof FleetClaimLeaseResult.Type;

/**
 * Status writes are set-shaped, so identical retries land the same row without a
 * replay key; the fence is attempt + fencing.
 */
/** Why an executor gave up on picking a task up; older executors omit it. */
export const FleetPickupFailure = Schema.Literals(["diverged", "unreadable"]);
export type FleetPickupFailure = typeof FleetPickupFailure.Type;

export const FleetClaimStatusInput = Schema.Struct({
  ...FleetClaimKey.fields,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
  status: FleetTaskStatus,
  pickupFailure: Schema.optionalKey(FleetPickupFailure),
});
export type FleetClaimStatusInput = typeof FleetClaimStatusInput.Type;

export const FleetClaimStatusResult = Schema.Struct({
  outcome: Schema.Literals(["recorded", "stale"]),
  claim: Schema.NullOr(FleetClaim),
});
export type FleetClaimStatusResult = typeof FleetClaimStatusResult.Type;

export const FleetClaimHeartbeatItem = Schema.Struct({
  ...FleetClaimKey.fields,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
});
export type FleetClaimHeartbeatItem = typeof FleetClaimHeartbeatItem.Type;

export const FleetHeartbeatAccepts = Schema.Struct({
  repos: Schema.Array(TrimmedNonEmptyString),
});
export type FleetHeartbeatAccepts = typeof FleetHeartbeatAccepts.Type;

export const FleetClaimHeartbeatInput = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  leases: Schema.Array(FleetClaimHeartbeatItem),
  /**
   * The newest coordinator term the heartbeating machine has heard of. Optional:
   * older clients never send it. The coordinator observes a strictly larger one
   * inside the renewal transaction, so a machine that fell behind refuses the
   * renewal instead of extending leases for a term it lost.
   */
  term: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * Repositories this machine can pick subtasks up for. Only a machine that
   * declares a repository is ever assigned its work; older clients never send it.
   */
  accepts: Schema.optional(FleetHeartbeatAccepts),
});
export type FleetClaimHeartbeatInput = typeof FleetClaimHeartbeatInput.Type;

export const FleetClaimHeartbeatOutcome = Schema.Literals([
  "renewed",
  "expired",
  "taken-over",
  "released",
  "not-claimed",
  "not-owned",
]);
export type FleetClaimHeartbeatOutcome = typeof FleetClaimHeartbeatOutcome.Type;

export const FleetClaimHeartbeatItemResult = Schema.Struct({
  ...FleetClaimKey.fields,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  outcome: FleetClaimHeartbeatOutcome,
  claim: Schema.NullOr(FleetClaim),
});
export type FleetClaimHeartbeatItemResult = typeof FleetClaimHeartbeatItemResult.Type;

export const FleetClaimHeartbeatResult = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  results: Schema.Array(FleetClaimHeartbeatItemResult),
  /** Present only when the heartbeat carried `accepts`. */
  assignments: Schema.optional(Schema.Array(FleetTaskAssignment)),
});
export type FleetClaimHeartbeatResult = typeof FleetClaimHeartbeatResult.Type;

/** Client-only. A timeout or 503 never becomes `taken-over`. */
export const FleetLeaseConfirmation = Schema.Literals(["confirmed", "unconfirmed", "lost"]);
export type FleetLeaseConfirmation = typeof FleetLeaseConfirmation.Type;

export class FleetClaimsError extends Schema.TaggedError<FleetClaimsError>()("FleetClaimsError", {
  reason: Schema.Literals(["storage", "unknown-repo", "not-coordinator", "parent-mismatch"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
