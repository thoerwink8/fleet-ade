import type { ScopedThreadRef } from "@t3tools/contracts";

// Same registry shape as upstream pingdotgg/t3code#49032 (MIT); the target is 等你处理, not the next row.
type PlanAdvanceToNextWaiting = (threadRef: ScopedThreadRef) => (() => void) | null;

let registeredPlanner: PlanAdvanceToNextWaiting | null = null;

export function registerAdvanceToNextWaiting(planner: PlanAdvanceToNextWaiting): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

/** Null means no sidebar is mounted or no other thread is waiting: stay on the thread. */
export function planAdvanceToNextWaiting(threadRef: ScopedThreadRef): (() => void) | null {
  return registeredPlanner?.(threadRef) ?? null;
}
