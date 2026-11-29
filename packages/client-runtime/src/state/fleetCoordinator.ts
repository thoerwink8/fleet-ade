import { WS_METHODS } from "@t3tools/contracts";
import type { EnvironmentId, FleetCoordinatorState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isAuthorizationFailure, subscribeFleetCoordinatorInSession } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  provideEnvironmentStreamPermissions,
} from "./runtime.ts";

export type FleetCoordinatorView = {
  readonly status: "loading" | "live" | "error";
  readonly state: FleetCoordinatorState | null;
  readonly error: "forbidden" | null;
};

const initial = (): FleetCoordinatorView => ({ status: "loading", state: null, error: null });

/**
 * The board's coordinator stream. A session gap resets to loading; an
 * authorization failure is reported as forbidden and not retried by the caller.
 */
const coordinatorChanges = (sourceId: EnvironmentId) =>
  followStreamInEnvironment(
    sourceId,
    Stream.unwrap(
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.make<FleetCoordinatorView>(initial());
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const subscription = SubscriptionRef.changes(supervisor.session).pipe(
          Stream.switchMap((session) => {
            if (Option.isNone(session)) {
              return Stream.fromEffect(SubscriptionRef.set(state, initial())).pipe(Stream.drain);
            }
            return Stream.unwrap(
              Effect.gen(function* () {
                const stream = yield* subscribeFleetCoordinatorInSession(session.value, {});
                return Stream.runForEach(stream, (next) =>
                  SubscriptionRef.set(state, { status: "live", state: next, error: null }),
                ).pipe(
                  Effect.catchCause((cause) =>
                    SubscriptionRef.update(state, (current): FleetCoordinatorView => ({
                      ...current,
                      status: "error",
                      error: isAuthorizationFailure(cause) ? "forbidden" : null,
                    })),
                  ),
                  Stream.fromEffect,
                  Stream.drain,
                );
              }),
            );
          }),
        );
        yield* subscription.pipe(Stream.runDrain, Effect.forkScoped);
        return SubscriptionRef.changes(state);
      }),
    ),
  );

export function createFleetCoordinatorAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const stateAtom = Atom.family((sourceId: EnvironmentId) =>
    runtime
      .atom(() => provideEnvironmentStreamPermissions(runtime, coordinatorChanges(sourceId)), {
        initialValue: initial(),
      })
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`fleet-coordinator:${sourceId}`)),
  );
  return {
    stateAtom,
    handover: createEnvironmentRpcCommand(runtime, {
      label: "fleet-coordinator:handover",
      tag: WS_METHODS.fleetCoordinatorHandover,
    }),
    takeover: createEnvironmentRpcCommand(runtime, {
      label: "fleet-coordinator:takeover",
      tag: WS_METHODS.fleetCoordinatorTakeover,
    }),
  };
}
