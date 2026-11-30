import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * The work payload of one assigned subtask. Written by `fleet_task_create`
 * (not yet shipped); an assignment with no row yet carries nothing.
 */
export const FleetTaskSpec = Schema.Struct({
  title: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
});
export type FleetTaskSpec = typeof FleetTaskSpec.Type;

/**
 * What the coordinator hands an executing machine in its heartbeat receipt.
 * Recomputed per heartbeat, never a queue, so a lost receipt converges.
 * Key fields inline: fleetClaims.ts imports this type back for the receipt.
 */
export const FleetTaskAssignment = Schema.Struct({
  repo: TrimmedNonEmptyString,
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
  taskId: TrimmedNonEmptyString,
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  fencing: TrimmedNonEmptyString,
  leaseUntil: Schema.String,
  branch: Schema.optional(TrimmedNonEmptyString),
  spec: Schema.optional(FleetTaskSpec),
});
export type FleetTaskAssignment = typeof FleetTaskAssignment.Type;
