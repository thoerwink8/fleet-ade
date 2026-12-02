import type { EnvironmentId, OrchestrationV2ThreadTitles, ThreadId } from "@t3tools/contracts";

import type { AtomCommandResult } from "./runtime.ts";

export type DelegatedParentOpening = "open" | "deleted" | "unreadable" | "stale" | "pending";

// Parents being read right now, so a second click on the same parent waits for the first.
const reading = new Set<string>();

/**
 * Whether a delegated thread's parent on another environment can be opened. The shell cannot tell
 * a deleted parent from one this client never loaded, so the environment is asked once; deleted
 * and unknown threads are absent from its titles.
 */
export async function checkDelegatedParent(input: {
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly read: () => Promise<AtomCommandResult<typeof OrchestrationV2ThreadTitles.Type, unknown>>;
  /** True once the user has gone elsewhere; a late answer must not pull them back. */
  readonly leftSince: () => boolean;
}): Promise<DelegatedParentOpening> {
  const key = `${input.environmentId}:${input.parentThreadId}`;
  if (reading.has(key)) return "pending";
  reading.add(key);
  try {
    const result = await input.read().catch(() => null);
    if (input.leftSince()) return "stale";
    if (result === null || result._tag === "Failure") return "unreadable";
    return result.value[input.parentThreadId] === undefined ? "deleted" : "open";
  } finally {
    reading.delete(key);
  }
}
