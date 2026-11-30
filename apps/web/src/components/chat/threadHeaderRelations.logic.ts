import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";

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

export interface ThreadHeaderFork {
  readonly threadId: ThreadId;
  readonly title: string;
}

export interface ThreadHeaderMenu {
  /** Null unless this thread is a fork. */
  readonly parent: ThreadHeaderRelations["parent"] | null;
  readonly merge: ThreadHeaderRelations["merge"] | null;
  /** Listed threads forked from this one; side chats and subagents are not forks. */
  readonly forks: ReadonlyArray<ThreadHeaderFork>;
  /** Forks that were archived, listed apart so they do not crowd the live ones. */
  readonly archivedForks: ReadonlyArray<ThreadHeaderFork>;
  /** Null when there is no agent session to disconnect. */
  readonly detach: { readonly disabled: boolean } | null;
}

type ForkShell = Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "forkedFrom">;

/**
 * What the whole header menu offers: the way back and the merge (a fork only), the threads
 * forked from this one, and disconnecting the agent session. The button shows when any of the
 * three has something to offer.
 */
export function resolveThreadHeaderMenu(input: {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly shells: ReadonlyArray<ForkShell>;
  /** Archived threads, from the archived snapshot; only their forks of this thread are used. */
  readonly archivedShells: ReadonlyArray<ForkShell>;
  readonly isHidden: (threadId: ThreadId) => boolean;
  readonly titleOf: (threadId: ThreadId) => string | undefined;
  readonly merging: boolean;
  readonly canDetach: boolean;
  readonly detaching: boolean;
}): ThreadHeaderMenu | null {
  const relations = resolveThreadHeaderRelations(input);
  const forksIn = (shells: ReadonlyArray<ForkShell>): ThreadHeaderFork[] =>
    shells
      .filter(
        (shell) =>
          isListedThreadLineage(shell.lineage) &&
          (shell.forkedFrom?.type === "run"
            ? shell.forkedFrom.threadId
            : shell.lineage.parentThreadId) === input.threadId &&
          !input.isHidden(shell.id),
      )
      .map((shell) => ({ threadId: shell.id, title: shell.title || "未命名会话" }));
  const forks = forksIn(input.shells);
  // A live copy is fresher than the archived snapshot, so it wins when both list a thread.
  const archivedForks = forksIn(input.archivedShells).filter(
    (fork) => !forks.some((live) => live.threadId === fork.threadId),
  );
  const detach = input.canDetach ? { disabled: input.detaching } : null;
  if (relations === null && forks.length === 0 && archivedForks.length === 0 && detach === null)
    return null;
  return {
    parent: relations?.parent ?? null,
    merge: relations?.merge ?? null,
    forks,
    archivedForks,
    detach,
  };
}
