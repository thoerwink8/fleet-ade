import type { OrchestrationV2ThreadTitles, ThreadId } from "@t3tools/contracts";

import type { AtomCommandResult } from "./runtime.ts";

export type DelegatedParentOpening = "open" | "deleted" | "unreadable" | "stale";

/**
 * Whether a delegated thread's parent on another environment can be opened. The shell cannot tell
 * a deleted parent from one this client never loaded, so the environment is asked once; deleted
 * and unknown threads are absent from its titles.
 */
export async function checkDelegatedParent(input: {
  readonly parentThreadId: ThreadId;
  readonly read: () => Promise<AtomCommandResult<typeof OrchestrationV2ThreadTitles.Type, unknown>>;
  /** True once the user has gone elsewhere; a late answer must not pull them back. */
  readonly leftSince: () => boolean;
}): Promise<DelegatedParentOpening> {
  const result = await input.read();
  if (input.leftSince()) return "stale";
  if (result._tag === "Failure") return "unreadable";
  return result.value[input.parentThreadId] === undefined ? "deleted" : "open";
}
