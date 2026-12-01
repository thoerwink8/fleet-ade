import { createFleetTaskControlAtoms } from "@t3tools/client-runtime/state/fleet-task-control";

import { connectionAtomRuntime } from "../connection/runtime";

export const fleetTaskControl = createFleetTaskControlAtoms(connectionAtomRuntime);
