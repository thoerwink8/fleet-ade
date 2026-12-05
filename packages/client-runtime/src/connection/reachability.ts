import type { EnvironmentId } from "@t3tools/contracts";

import type { EnvironmentConnectionPhase } from "./presentation.ts";

/**
 * How long an environment that left "connected" for a phase that heals by itself still counts as
 * connected in thread lists. A dropped socket usually reconnects within this window, and a row
 * that moves out and back on every blip is worse than a row that is briefly out of date.
 */
export const DISCONNECT_GRACE_MS = 5_000;

/** The one answer to "is this environment's connection up". Lists and counts read it, not the phase. */
export function isEnvironmentConnected(phase: EnvironmentConnectionPhase | null | undefined) {
  return phase === "connected";
}

/**
 * Phases that usually end by themselves in seconds: the first attempt, a retry, a network drop.
 * The others (`available`, `error`, `unsupported`) wait on the user, so they never get the grace.
 */
function isTransientPhase(phase: EnvironmentConnectionPhase): boolean {
  return phase === "connecting" || phase === "reconnecting" || phase === "offline";
}

export interface EnvironmentReachability {
  /** Environments whose threads are listed as disconnected. */
  readonly disconnected: ReadonlySet<EnvironmentId>;
  /** When each environment still inside its grace window stopped being connected. */
  readonly graceStartedAt: ReadonlyMap<EnvironmentId, number>;
}

export const INITIAL_ENVIRONMENT_REACHABILITY: EnvironmentReachability = Object.freeze({
  disconnected: new Set<EnvironmentId>(),
  graceStartedAt: new Map<EnvironmentId, number>(),
});

/**
 * Which environments count as disconnected at `now`. One enters after the whole grace window
 * without a connection, or at once in a phase that waits on the user, and leaves the moment it
 * connects. Once in, it stays through any non-connected phase. `nextCheckAt` is when the answer
 * can change without a phase change.
 */
export function resolveEnvironmentReachability(input: {
  readonly phases: ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>;
  readonly previous: EnvironmentReachability;
  readonly now: number;
  readonly graceMs?: number;
}): { readonly reachability: EnvironmentReachability; readonly nextCheckAt: number | null } {
  const { phases, previous, now, graceMs = DISCONNECT_GRACE_MS } = input;
  const disconnected = new Set<EnvironmentId>();
  const graceStartedAt = new Map<EnvironmentId, number>();
  let nextCheckAt: number | null = null;
  for (const [environmentId, phase] of phases) {
    if (isEnvironmentConnected(phase)) continue;
    if (previous.disconnected.has(environmentId) || !isTransientPhase(phase)) {
      disconnected.add(environmentId);
      continue;
    }
    const startedAt = previous.graceStartedAt.get(environmentId) ?? now;
    if (now - startedAt >= graceMs) {
      disconnected.add(environmentId);
      continue;
    }
    graceStartedAt.set(environmentId, startedAt);
    const dueAt = startedAt + graceMs;
    nextCheckAt = nextCheckAt === null ? dueAt : Math.min(nextCheckAt, dueAt);
  }
  // Readers compare the set by identity, so it only changes when its members do.
  const sameDisconnected =
    disconnected.size === previous.disconnected.size &&
    [...disconnected].every((id) => previous.disconnected.has(id));
  const sameGrace =
    graceStartedAt.size === previous.graceStartedAt.size &&
    [...graceStartedAt].every(([id, at]) => previous.graceStartedAt.get(id) === at);
  return {
    reachability:
      sameDisconnected && sameGrace
        ? previous
        : {
            disconnected: sameDisconnected ? previous.disconnected : disconnected,
            graceStartedAt,
          },
    nextCheckAt,
  };
}
