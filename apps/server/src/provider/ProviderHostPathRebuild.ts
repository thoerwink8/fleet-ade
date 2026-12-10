import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { HostPathSettled } from "../os-jank.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export class ProviderLiveSessions extends Context.Service<
  ProviderLiveSessions,
  {
    /**
     * Runs `use` with those of `instanceIds` that hold no session, live or starting, as the
     * session manager sees it now. No session starts on any instance until `use` is done, so
     * what `use` rebuilds is still idle when it does.
     */
    readonly withIdleInstances: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      use: (idle: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderHostPathRebuild/ProviderLiveSessions") {}

export const layerLiveSessionsFromManager = Layer.effect(
  ProviderLiveSessions,
  Effect.gen(function* () {
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    return ProviderLiveSessions.of({ withIdleInstances: manager.withIdleInstances });
  }),
);

// Drivers copy the environment when built, before the launch PATH read ends. If it grew PATH,
// rebuild every enabled instance with no session, live or starting, no one-off call and no sign-in; a busy one keeps its old PATH
// until its next rebuild. The session manager judges and holds off new sessions while the rebuild
// runs, so no turn is cut off. Own fiber, so no caller's cancellation drops it half done.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settled = yield* HostPathSettled;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const sessions = yield* ProviderLiveSessions;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // A sign-in lives in the instance scope, so a rebuild would drop it without a word. This runs
    // under the lock a sign-in registers through, so none starts between the check and the rebuild.
    const notSigningIn = (instanceId: ProviderInstanceId) =>
      instances.getInstance(instanceId).pipe(
        Effect.flatMap(
          (instance) => instance?.auth?.isChangingCredentials ?? Effect.succeed(false),
        ),
        Effect.map((changing) => !changing),
      );

    yield* settled.pipe(
      Effect.flatMap((grew) =>
        grew
          ? providers.getProviders.pipe(
              Effect.flatMap((all) =>
                sessions.withIdleInstances(
                  all.filter((provider) => provider.enabled).map((provider) => provider.instanceId),
                  (idle) =>
                    Effect.filter(idle, notSigningIn).pipe(
                      Effect.flatMap((rebuildable) =>
                        rebuildable.length === 0 ? Effect.void : mutator.rebuild(rebuildable),
                      ),
                    ),
                ),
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
