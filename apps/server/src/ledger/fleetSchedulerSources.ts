import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";

// One invocation so every source closes over the same FleetSummary instance:
// the redispatch writes the awaiting-machine set and the stale sweep reads it.
const registerFleetSources = Effect.gen(function* () {
  const scheduler = yield* Scheduler.Scheduler;
  const summary = yield* FleetSummary.FleetSummary;
  const redispatch = yield* FleetRedispatch.FleetRedispatch;
  yield* scheduler.register("fleet-summary-stale", summary.sweepStale);
  yield* scheduler.register("fleet-summary-cleanup", summary.cleanupDone);
  yield* scheduler.register("fleet-redispatch", redispatch.tick.pipe(Effect.asVoid));
});

/**
 * The production composition behind the fleet scheduler sources, exported so
 * the wiring test builds exactly what server.ts builds. The chain matters:
 * mergeAll leaves the redispatch's inputs unsatisfied, and `FleetClaims.layer`
 * carries its own LedgerDb where the ambient-SqlClient variant would not.
 */
export const layerFleetScheduler = Layer.effectDiscard(registerFleetSources).pipe(
  Layer.provideMerge(FleetRedispatch.layer),
  Layer.provideMerge(FleetClaims.layer),
  Layer.provideMerge(FleetSummary.layer),
);
