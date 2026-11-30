import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

/**
 * Stop and redispatch one attempt of a fleet subtask. Both commands carry
 * `expectedAttempt` in their input; the server compares it so a stale click
 * never touches a newer attempt. `permissionAtom` is operate-scoped.
 */
export function createFleetTaskControlAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    stop: createEnvironmentRpcCommand(runtime, {
      label: "fleet-task:stop",
      tag: WS_METHODS.fleetTaskStop,
    }),
    redispatch: createEnvironmentRpcCommand(runtime, {
      label: "fleet-task:redispatch",
      tag: WS_METHODS.fleetTaskRedispatch,
    }),
  };
}
