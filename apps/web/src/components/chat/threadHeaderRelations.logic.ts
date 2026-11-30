import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import type { OrchestrationV2ThreadProjection, RunId, ThreadId } from "@t3tools/contracts";

export interface ThreadHeaderRelations {
  readonly parent: {
    readonly threadId: ThreadId;
    /** Null when the parent is hidden or its title is not known; the menu then says only 原会话. */
    readonly title: string | null;
  };
  readonly merge: {
    /** The run to merge, null while none can be. */
    readonly runId: RunId | null;
    readonly disabled: boolean;
    /** Why merging is off, or what it does when on. */
    readonly hint: string;
  };
}

/**
 * What the header's 会话关系 menu offers. Only a fork has a parent to go back to, so any other
 * thread gets no button. Merging follows the same rule as the details panel: the newest finished
 * run, unless a newer one is still going.
 */
export function resolveThreadHeaderRelations(input: {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly isHidden: (threadId: ThreadId) => boolean;
  readonly titleOf: (threadId: ThreadId) => string | undefined;
  readonly merging: boolean;
}): ThreadHeaderRelations | null {
  const { projection } = input;
  const threadId = resolveMergeBackTargetThreadId(projection);
  if (projection === null || threadId === null) return null;
  const title = input.isHidden(threadId) ? null : (input.titleOf(threadId) ?? null);
  const run = resolveLatestMergeBackRun(projection);
  return {
    parent: { threadId, title },
    merge: {
      runId: run?.id ?? null,
      disabled: run === null || input.merging,
      hint: input.merging
        ? "正在合并回原会话"
        : run === null
          ? "请先在这个分叉中完成一次运行，再合并回去"
          : title === null
            ? "把这个会话合并回原会话"
            : `把这个会话合并回 ${title}`,
    },
  };
}
