import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { HostPathSettled } from "../os-jank.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export class ProviderLiveSessions extends Context.Service<
  ProviderLiveSessions,
  {
    /** A failed lookup must answer true: a session may be running on the instance. */
    readonly hasLiveSession: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  }
>()("t3/provider/ProviderHostPathRebuild/ProviderLiveSessions") {}

export const layerLiveSessionsFromProjection = Layer.effect(
  ProviderLiveSessions,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return ProviderLiveSessions.of({
      hasLiveSession: Effect.fn("ProviderLiveSessions.hasLiveSession")(
        (instanceId: ProviderInstanceId) =>
          sql<{ readonly found: number }>`
          SELECT 1 AS found
          FROM orchestration_v2_projection_provider_sessions
          WHERE provider_instance_id = ${instanceId}
            AND status NOT IN ('stopped', 'error')
          LIMIT 1
        `.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not look up live provider sessions.", cause).pipe(
                Effect.as(true),
              ),
            ),
          ),
      ),
    });
  }),
);

// Drivers copy the environment when built, before the launch PATH read ends. If it grew PATH,
// rebuild every enabled instance with no live session; a running one keeps its old PATH until its
// next rebuild. Own fiber, so no caller's cancellation drops it half done.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settled = yield* HostPathSettled;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const sessions = yield* ProviderLiveSessions;

    yield* settled.pipe(
      Effect.flatMap((grew) =>
        grew
          ? providers.getProviders.pipe(
              Effect.flatMap((all) =>
                Effect.filter(
                  all.filter((provider) => provider.enabled),
                  (provider) =>
                    sessions.hasLiveSession(provider.instanceId).pipe(Effect.map((busy) => !busy)),
                ),
              ),
              Effect.flatMap((idle) =>
                idle.length === 0
                  ? Effect.void
                  : mutator.rebuild(idle.map((provider) => provider.instanceId)),
              ),
            )
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not rebuild providers after the launch PATH read.", cause),
      ),
      Effect.forkScoped,
    );
  }),
);
