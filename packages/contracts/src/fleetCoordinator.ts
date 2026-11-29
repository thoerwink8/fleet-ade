import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";

export const FleetTermExchangeInput = Schema.Struct({
  term: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  coordinatorId: EnvironmentId,
});
export type FleetTermExchangeInput = typeof FleetTermExchangeInput.Type;

/** The answering machine's converged snapshot, so the caller learns the larger term it may not know. */
export const FleetTermExchangeResult = Schema.Struct({
  term: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  coordinatorId: Schema.NullOr(EnvironmentId),
});
export type FleetTermExchangeResult = typeof FleetTermExchangeResult.Type;

/**
 * One machine's view of the fleet coordinator for the board and the session entry.
 * The term itself is server-only (#99): clients read only who coordinates and where
 * the current coordinator session lives. `sessionThreadId` is set only when the
 * answering machine is the coordinator itself.
 */
export const FleetCoordinatorState = Schema.Struct({
  coordinatorId: Schema.NullOr(EnvironmentId),
  sessionThreadId: Schema.NullOr(Schema.String),
});
export type FleetCoordinatorState = typeof FleetCoordinatorState.Type;

/** What a linked machine answers when asked for its current coordinator session. */
export const FleetCoordinatorSessionDigest = Schema.Struct({
  threadId: Schema.NullOr(Schema.String),
  /** Machine label as this environment knows itself, for text seeds. */
  label: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  sessionRun: Schema.NullOr(Schema.String),
  lastProgress: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
});
export type FleetCoordinatorSessionDigest = typeof FleetCoordinatorSessionDigest.Type;

/** Handover results as the board shows them; the term stays server-side. */
export const FleetCoordinatorHandoverOutcome = Schema.Struct({
  outcome: Schema.Literals(["handed-over", "handed-over-unconfirmed", "stale"]),
});
export type FleetCoordinatorHandoverOutcome = typeof FleetCoordinatorHandoverOutcome.Type;

export const FleetCoordinatorTakeoverOutcome = Schema.Struct({
  outcome: Schema.Literals(["taken-over", "needs-confirmation", "stale"]),
});
export type FleetCoordinatorTakeoverOutcome = typeof FleetCoordinatorTakeoverOutcome.Type;

export class FleetCoordinatorClientError extends Schema.TaggedError<FleetCoordinatorClientError>()(
  "FleetCoordinatorClientError",
  {
    reason: Schema.Literals(["storage", "unknown-target", "peer-unreachable", "not-coordinator"]),
    message: Schema.String,
  },
) {}

export const FleetTermHandoverInput = Schema.Struct({
  /**
   * The machine the coordinator hands over to. It must be the calling machine;
   * omitted means the caller itself.
   */
  target: Schema.optional(EnvironmentId),
});
export type FleetTermHandoverInput = typeof FleetTermHandoverInput.Type;

/**
 * `handed-over` when the target acknowledged the new term, `handed-over-unconfirmed`
 * when the local term moved but the target could not be reached. `stale` carries the
 * snapshot that won instead; this machine adopts it, so the fleet keeps one term.
 */
export const FleetTermHandoverResult = Schema.Struct({
  outcome: Schema.Literals(["handed-over", "handed-over-unconfirmed", "stale"]),
  term: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  coordinatorId: Schema.NullOr(EnvironmentId),
});
export type FleetTermHandoverResult = typeof FleetTermHandoverResult.Type;

/**
 * `taken-over` when this machine is now the coordinator, `needs-confirmation` when
 * the current coordinator cannot be reached and no force was given: no takeover
 * write is committed. `stale` carries the snapshot that won instead; this machine
 * adopts it.
 */
export const FleetTermTakeoverResult = Schema.Struct({
  outcome: Schema.Literals(["taken-over", "needs-confirmation", "stale"]),
  term: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  coordinatorId: Schema.NullOr(EnvironmentId),
});
export type FleetTermTakeoverResult = typeof FleetTermTakeoverResult.Type;

export class FleetCoordinatorError extends Schema.TaggedError<FleetCoordinatorError>()(
  "FleetCoordinatorError",
  {
    reason: Schema.Literals([
      "storage",
      "unknown-coordinator",
      "unknown-target",
      "third-party-target",
      "peer-unreachable",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
