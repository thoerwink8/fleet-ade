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
