import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { providerStatusSince } from "./ProviderReadinessGate.ts";

/**
 * A turn that ends on an authentication failure means the cached login status is wrong. Probing
 * that instance publishes the new status to clients without a manual refresh.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "error" &&
        event.payload.failure.class === "auth_error" &&
        event.payload.status !== "running" &&
        event.payload.status !== "pending"
          ? Effect.gen(function* () {
              const shell = yield* projections.getThreadShell(event.payload.threadId);
              if (shell === null) return;
              yield* providerStatusSince(
                providers,
                shell.providerInstanceId,
                DateTime.toEpochMillis(event.payload.updatedAt),
              );
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.auth-failure-refresh.failed", { cause }),
              ),
            )
          : Effect.void,
      ),
    );
  }),
);
