import { useAtomValue } from "@effect/atom-react";
import { createFleetCoordinatorAtoms } from "@t3tools/client-runtime/state/fleet-coordinator";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const fleetCoordinator = createFleetCoordinatorAtoms(connectionAtomRuntime);

const emptyAtom = Atom.make(
  AsyncResult.success({ status: "loading" as const, state: null, error: null }),
);

export function useFleetCoordinator(sourceEnvironmentId: EnvironmentId | null) {
  const result = useAtomValue(
    sourceEnvironmentId === null ? emptyAtom : fleetCoordinator.stateAtom(sourceEnvironmentId),
  );
  return AsyncResult.getOrElse(result, () => ({
    status: "loading" as const,
    state: null,
    error: null,
  }));
}
