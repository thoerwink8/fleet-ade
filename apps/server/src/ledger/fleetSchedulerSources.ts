import * as Effect from "effect/Effect";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";

/**
 * The fleet scheduler registrations, one invocation so every source closes over
 * the same FleetSummary instance: redispatch writes the awaiting-machine set
 * and the stale sweep reads it. server.ts and the wiring test both run this.
 */
export const registerFleetSources = Effect.gen(function* () {
  const scheduler = yield* Scheduler.Scheduler;
  const summary = yield* FleetSummary.FleetSummary;
  const redispatch = yield* FleetRedispatch.FleetRedispatch;
  yield* scheduler.register("fleet-summary-stale", summary.sweepStale);
  yield* scheduler.register("fleet-summary-cleanup", summary.cleanupDone);
  yield* scheduler.register("fleet-redispatch", redispatch.tick.pipe(Effect.asVoid));
});
