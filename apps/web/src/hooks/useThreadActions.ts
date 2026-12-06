import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  type ScopedThreadRef,
  ThreadId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useRouter } from "@tanstack/react-router";

import { getFallbackThreadIdAfterDelete, pinOrderKeyBetween } from "../components/Sidebar.logic";
import { dismissComposerSendFailure } from "../components/chat/composerSendFailureStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentSession, readEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { orchestrationEnvironment } from "../state/orchestration";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useClosedViewStore } from "../closedViewStore";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { announce } from "../lib/announce";
import { batchWorktreeDeleteConfirmCopy, threadDeleteConfirmCopy } from "../lib/threadConfirmCopy";
import { readLocalApi } from "../localApi";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentThreadRefs,
  readProject,
  readThreadShell,
  readThreadShells,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import {
  describeWorktreeCleanupFailure,
  formatWorktreePathForDisplay,
  getOrphanedWorktreePathForThread,
} from "../worktreeCleanup";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "./useSettings";
import { useThreadTrashCommands } from "./useThreadTrashCommands";
import { environmentKeepsDeletedThreads } from "../lib/recentlyDeleted.logic";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice, showThreadUndoNotices } from "./showThreadUndoNotice";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export class ThreadArchiveBlockedError extends Schema.TaggedError<ThreadArchiveBlockedError>()(
  "ThreadArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "智能体仍在运行时无法归档。";
  }
}

export class ThreadSettlementUnsupportedError extends Schema.TaggedError<ThreadSettlementUnsupportedError>()(
  "ThreadSettlementUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持标为完成。请更新后台服务后再使用“标为完成”。";
  }
}

export class ThreadSnoozeUnsupportedError extends Schema.TaggedError<ThreadSnoozeUnsupportedError>()(
  "ThreadSnoozeUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持暂缓。请更新后台服务后再使用“暂缓”。";
  }
}

export class ThreadSnoozeBlockedError extends Schema.TaggedError<ThreadSnoozeBlockedError>()(
  "ThreadSnoozeBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "此会话正在等你处理。请先回复待处理的请求，再暂缓它。";
  }
}

function topOfPinnedRunOrderKey(): string | undefined {
  let firstKey: string | null = null;
  for (const shell of readThreadShells()) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  return pinOrderKeyBetween(null, firstKey) ?? undefined;
}

export class ThreadAutoSettleOptOutUnsupportedError extends Schema.TaggedError<ThreadAutoSettleOptOutUnsupportedError>()(
  "ThreadAutoSettleOptOutUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持按会话关闭自动标为完成。请更新后台服务后再使用该功能。";
  }
}

export class ThreadPinningUnsupportedError extends Schema.TaggedError<ThreadPinningUnsupportedError>()(
  "ThreadPinningUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持置顶。请更新后台服务后再使用“置顶”。";
  }
}

export class ThreadCommanderUnsupportedError extends Schema.TaggedError<ThreadCommanderUnsupportedError>()(
  "ThreadCommanderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持指挥会话标记。请更新后台服务后再使用“标成指挥”。";
  }
}

export class ThreadPinReorderUnsupportedError extends Schema.TaggedError<ThreadPinReorderUnsupportedError>()(
  "ThreadPinReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "这台电脑的后台服务尚不支持重新排列置顶会话。请更新后台服务后再调整置顶顺序。";
  }
}

export class ThreadActiveReorderUnsupportedError extends Schema.TaggedError<ThreadActiveReorderUnsupportedError>()(
  "ThreadActiveReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "请更新这台电脑的后台服务，以重新排列活动会话。";
  }
}

export function selectNextThreadKeyAfterArchive(input: {
  readonly orderedThreadKeys: readonly string[];
  readonly currentThreadKey: string;
  readonly removedThreadKeys?: ReadonlySet<string>;
}): string | null {
  const { orderedThreadKeys, currentThreadKey, removedThreadKeys } = input;
  const isRemoved = (key: string) =>
    key === currentThreadKey || removedThreadKeys?.has(key) === true;
  const currentIndex = orderedThreadKeys.indexOf(currentThreadKey);
  if (currentIndex === -1) {
    return orderedThreadKeys.find((key) => !isRemoved(key)) ?? null;
  }
  for (let index = currentIndex + 1; index < orderedThreadKeys.length; index++) {
    const key = orderedThreadKeys[index]!;
    if (!isRemoved(key)) return key;
  }
  for (let index = currentIndex - 1; index >= 0; index--) {
    const key = orderedThreadKeys[index]!;
    if (!isRemoved(key)) return key;
  }
  return null;
}

export async function navigateAfterThreadDeletion(navigate: () => Promise<void>) {
  const result = await settlePromise(navigate);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "会话已删除，但无法跳转页面",
        description: error instanceof Error ? error.message : "发生错误。",
      }),
    );
  }
}

function useMarkThreadUnread() {
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  return async (target: ScopedThreadRef): Promise<AtomCommandResult<unknown, unknown>> => {
    ThreadUndo.invalidate("dismiss-attention", scopedThreadKey(target));
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      return markThreadUnreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
    }
    const thread = readThreadShell(target);
    markThreadUnreadLocal(scopedThreadKey(target), thread?.latestRun?.completedAt);
    return AsyncResult.success(undefined);
  };
}

export function useAcknowledgeThreadWoke() {
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return (target: ScopedThreadRef, wokeAt: string) => {
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      void visitThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, visitedAt: wokeAt },
      });
      return;
    }
    markThreadVisited(scopedThreadKey(target), wokeAt);
  };
}

// These Undos restore a thread's place in the list, which archiving or deleting it ends.
const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin", "dismiss-attention"];

function expireThreadUndos(target: ScopedThreadRef, kinds: readonly string[]) {
  for (const kind of kinds) ThreadUndo.invalidate(kind, scopedThreadKey(target));
}

function clearDeletedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().removeThread(ref);
  useDiffPanelStore.getState().removeThread(ref);
}

/** A No project thread that already has its own folder, on a server that can promote it. */
export function canTurnThreadIntoProject(threadRef: ScopedThreadRef): boolean {
  const thread = readThreadShell(threadRef);
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(threadRef.environmentId);
  if (!thread?.worktreePath || config?.environment.capabilities.threadProjectFromScratch !== true) {
    return false;
  }
  const project = readProject({
    environmentId: threadRef.environmentId,
    projectId: thread.projectId,
  });
  return project !== null && isScratchProject(project, config.scratchWorkspaceRoot);
}

function threadOperationFailure(target: ScopedThreadRef) {
  return readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? null
    : AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: "此连接无法修改会话。",
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      );
}

export function useThreadActions() {
  const archiveThreadMutation = useOrchestrationCommand(threadEnvironment.archive, {
    reportFailure: false,
  });
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const deleteThreadMutation = useOrchestrationCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const batchThreadsMutation = useOrchestrationCommand(threadEnvironment.batch, {
    reportFailure: false,
  });
  const settleThreadMutation = useOrchestrationCommand(threadEnvironment.settle, {
    reportFailure: false,
  });
  const unsettleThreadMutation = useOrchestrationCommand(threadEnvironment.unsettle, {
    reportFailure: false,
  });
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const unpinThreadMutation = useOrchestrationCommand(threadEnvironment.unpin, {
    reportFailure: false,
  });
  const markCommanderMutation = useOrchestrationCommand(threadEnvironment.markCommander, {
    reportFailure: false,
  });
  const unmarkCommanderMutation = useOrchestrationCommand(threadEnvironment.unmarkCommander, {
    reportFailure: false,
  });
  const setThreadAutoSettleMutation = useOrchestrationCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const reorderPinnedThreadMutation = useOrchestrationCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(threadEnvironment.snooze, {
    reportFailure: false,
  });
  const unsnoozeThreadMutation = useOrchestrationCommand(threadEnvironment.unsnooze, {
    reportFailure: false,
  });
  const markThreadUnread = useMarkThreadUnread();
  const createProjectFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });
  const stopThreadSession = useOrchestrationCommand(threadEnvironment.stopSession);
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const loadSessionState = useAtomQueryRunner(environmentSession.sessionStateAtom, {
    reportFailure: false,
  });
  const loadWorktreeThreadIds = useAtomQueryRunner(orchestrationEnvironment.worktreeThreadIds, {
    reportFailure: false,
    refresh: true,
  });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const { restoreDeletedThread } = useThreadTrashCommands();
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearProjectDraftThreadById = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadById,
  );
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const keepsDeletedThreads = (environmentId: EnvironmentId) =>
    environmentKeepsDeletedThreads(
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
    );

  const resolveThreadTarget = (target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  };
  const getCurrentRouteThreadRef = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  };

  const unarchiveThread = async (target: ScopedThreadRef, opts: { navigate?: boolean } = {}) => {
    ThreadUndo.invalidate("archive", scopedThreadKey(target));
    const result = await unarchiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Failure") {
      return result;
    }
    useClosedViewStore.getState().forgetThread(target);
    refreshArchivedThreadsForEnvironment(target.environmentId);
    if (opts.navigate) {
      return settlePromise(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        }),
      );
    }
    return result;
  };

  /**
   * Unarchives a thread the user closed. Uses the batch command because its per-thread status is
   * the server saying whether the thread exists; a failed command says nothing about that.
   */
  const reopenArchivedThread = async (
    target: ScopedThreadRef,
  ): Promise<"reopened" | "gone" | "unavailable"> => {
    if (threadOperationFailure(target)) return "unavailable";
    const result = await batchThreadsMutation({
      environmentId: target.environmentId,
      input: { operation: "unarchive", threadIds: [target.threadId] },
    });
    if (result._tag === "Failure") return "unavailable";
    const status = result.value.batch?.items.find(
      (item) => item.threadId === target.threadId,
    )?.status;
    if (status === "not_found" || status === "deleted") return "gone";
    if (status !== "applied" && status !== "already_target") return "unavailable";
    ThreadUndo.invalidate("archive", scopedThreadKey(target));
    useClosedViewStore.getState().forgetThread(target);
    refreshArchivedThreadsForEnvironment(target.environmentId);
    return "reopened";
  };

  const navigateAfterArchive = async (
    nextThreadKey: string | null,
    fallbackProject: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    } | null,
  ): Promise<void> => {
    const nextThreadRef = nextThreadKey ? parseScopedThreadKey(nextThreadKey) : null;
    const nextThread = nextThreadRef ? readThreadShell(nextThreadRef) : null;
    if (nextThread !== null && nextThread.archivedAt == null) {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(nextThread.environmentId, nextThread.id)),
      });
      return;
    }
    if (fallbackProject !== null) {
      await handleNewThread(
        scopeProjectRef(fallbackProject.environmentId, fallbackProject.projectId),
      );
      return;
    }
    await router.navigate({ to: "/" });
  };

  const archiveThread = async (target: ScopedThreadRef, opts: { onArchived?: () => void } = {}) => {
    const resolved = resolveThreadTarget(target);
    if (!resolved) return AsyncResult.success(undefined);
    const { thread, threadRef } = resolved;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        ),
      );
    }

    const requestingRouteHref = router.state.location.href;
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const threadKey = scopedThreadKey(threadRef);
    const shouldNavigateAfterArchive =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    const nextThreadKey = shouldNavigateAfterArchive
      ? selectNextThreadKeyAfterArchive({
          orderedThreadKeys: useThreadSelectionStore.getState().visibleThreadKeys,
          currentThreadKey: threadKey,
        })
      : null;
    const action = ThreadUndo.begin("archive", threadKey);
    const archiveResult = await archiveThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (archiveResult._tag === "Failure") {
      action.finish();
      return archiveResult;
    }
    expireThreadUndos(threadRef, LIST_PLACEMENT_UNDO_KINDS);
    const wokeAt = threadWokeAt(thread, { now: new Date().toISOString() });
    if (wokeAt !== null) {
      markThreadVisited(threadKey, wokeAt);
    }
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    useClosedViewStore.getState().remember({ kind: "thread", threadRef, title: thread.title });
    opts.onArchived?.();
    showThreadUndoNotice({
      action: "Archived",
      title: thread.title,
      claim: action,
      undo: () => unarchiveThread(threadRef, { navigate: shouldNavigateAfterArchive }),
      failureTitle: "无法撤销归档",
    });

    if (shouldNavigateAfterArchive && router.state.location.href === requestingRouteHref) {
      const navigationResult = await settlePromise(() =>
        navigateAfterArchive(nextThreadKey, {
          environmentId: thread.environmentId,
          projectId: thread.projectId,
        }),
      );
      if (navigationResult._tag === "Failure") {
        return navigationResult;
      }
      return archiveResult;
    }

    return archiveResult;
  };

  /** Batch archive across environments with a single unified Undo notice for succeeded items. */
  const archiveThreads = async (
    targets: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ThreadId;
      readonly title?: string;
    }>,
  ): Promise<{
    readonly archivedKeys: ReadonlySet<string>;
    readonly prunedKeys: ReadonlySet<string>;
    readonly failures: readonly string[];
  }> => {
    const archivedKeys = new Set<string>();
    const prunedKeys = new Set<string>();
    const failures: string[] = [];
    if (targets.length === 0) {
      return { archivedKeys, prunedKeys, failures };
    }

    const requestingRouteHref = router.state.location.href;
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const currentRouteThreadKey = currentRouteThreadRef
      ? scopedThreadKey(currentRouteThreadRef)
      : null;
    const orderedThreadKeysSnapshot = useThreadSelectionStore.getState().visibleThreadKeys;
    const nowIso = new Date().toISOString();

    type ArchiveCandidate = {
      readonly threadRef: ScopedThreadRef;
      readonly key: string;
      readonly title: string;
      readonly projectId: ProjectId | null;
      readonly wokeAt: string | null;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
    };

    const candidatesByKey = new Map<string, ArchiveCandidate>();
    const groups = new Map<EnvironmentId, ArchiveCandidate[]>();
    for (const target of targets) {
      const threadRef = scopeThreadRef(target.environmentId, target.id);
      const key = scopedThreadKey(threadRef);
      if (candidatesByKey.has(key)) continue;
      const shell = readThreadShell(threadRef);
      const candidate: ArchiveCandidate = {
        threadRef,
        key,
        title: shell?.title ?? target.title ?? target.id,
        projectId: shell?.projectId ?? null,
        wokeAt: shell ? threadWokeAt(shell, { now: nowIso }) : null,
        claim: ThreadUndo.begin("archive", key),
      };
      candidatesByKey.set(key, candidate);
      const group = groups.get(target.environmentId);
      if (group) group.push(candidate);
      else groups.set(target.environmentId, [candidate]);
    }

    const succeededEntries: ArchiveCandidate[] = [];
    const affectedEnvironments = new Set<EnvironmentId>();
    let interrupted = false;

    for (const [environmentId, entries] of groups) {
      if (interrupted) {
        for (const entry of entries) entry.claim.finish();
        continue;
      }
      const permissionFailure = threadOperationFailure(entries[0]!.threadRef);
      if (permissionFailure) {
        for (const entry of entries) entry.claim.finish();
        const error = squashAtomCommandFailure(permissionFailure);
        failures.push(error instanceof Error ? error.message : "发生错误。");
        continue;
      }
      const result = await batchThreadsMutation({
        environmentId,
        input: {
          operation: "archive",
          threadIds: entries.map((entry) => entry.threadRef.threadId),
        },
      });
      if (result._tag === "Failure") {
        for (const entry of entries) entry.claim.finish();
        if (isAtomCommandInterrupted(result)) {
          interrupted = true;
          continue;
        }
        const error = squashAtomCommandFailure(result);
        failures.push(error instanceof Error ? error.message : "请求失败");
        continue;
      }
      const entryByThreadId = new Map(
        entries.map((entry) => [entry.threadRef.threadId, entry] as const),
      );
      const handled = new Set<ThreadId>();
      for (const item of result.value.batch?.items ?? []) {
        const entry = entryByThreadId.get(item.threadId);
        if (!entry) continue;
        handled.add(item.threadId);
        if (item.status === "applied") {
          archivedKeys.add(entry.key);
          prunedKeys.add(entry.key);
          succeededEntries.push(entry);
          affectedEnvironments.add(environmentId);
          continue;
        }
        entry.claim.finish();
        if (
          item.status === "deleted" ||
          item.status === "not_found" ||
          item.status === "already_target"
        ) {
          prunedKeys.add(entry.key);
        } else if (item.status === "running") {
          failures.push(`${entry.title} 正在运行，未归档`);
        } else if (item.status === "rejected") {
          failures.push(`${entry.title} 未归档`);
        }
      }
      for (const entry of entries) {
        if (!handled.has(entry.threadRef.threadId)) entry.claim.finish();
      }
    }

    if (succeededEntries.length > 0) {
      for (const entry of succeededEntries) {
        expireThreadUndos(entry.threadRef, LIST_PLACEMENT_UNDO_KINDS);
        useClosedViewStore
          .getState()
          .remember({ kind: "thread", threadRef: entry.threadRef, title: entry.title });
        if (entry.wokeAt !== null) {
          markThreadVisited(entry.key, entry.wokeAt);
        }
      }
      for (const environmentId of affectedEnvironments) {
        refreshArchivedThreadsForEnvironment(environmentId);
      }
      const archivedCurrentRoute =
        currentRouteThreadKey !== null && archivedKeys.has(currentRouteThreadKey);
      showThreadUndoNotices(
        succeededEntries.map((entry) => ({
          action: "Archived",
          title: entry.title,
          claim: entry.claim,
          undo: () =>
            unarchiveThread(entry.threadRef, {
              navigate: archivedCurrentRoute && entry.key === currentRouteThreadKey,
            }),
          failureTitle: "无法撤销归档",
        })),
      );
      if (archivedCurrentRoute && router.state.location.href === requestingRouteHref) {
        const nextThreadKey = selectNextThreadKeyAfterArchive({
          orderedThreadKeys: orderedThreadKeysSnapshot,
          currentThreadKey: currentRouteThreadKey,
          removedThreadKeys: archivedKeys,
        });
        const currentEntry = candidatesByKey.get(currentRouteThreadKey);
        const navigationResult = await settlePromise(() =>
          navigateAfterArchive(
            nextThreadKey,
            currentEntry?.projectId !== null && currentEntry !== undefined
              ? {
                  environmentId: currentEntry.threadRef.environmentId,
                  projectId: currentEntry.projectId,
                }
              : null,
          ),
        );
        if (navigationResult._tag === "Failure" && !isAtomCommandInterrupted(navigationResult)) {
          const error = squashAtomCommandFailure(navigationResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "会话已归档，但无法跳转页面",
              description: error instanceof Error ? error.message : "发生错误。",
            }),
          );
        }
      }
    }

    return { archivedKeys, prunedKeys, failures };
  };

  const deleteThread = async (
    target: ScopedThreadRef,
    opts: {
      deletedThreadKeys?: ReadonlySet<string>;
      /** Asks inside the delete, so one dialog covers the thread and its worktree; cancelling deletes nothing. */
      confirmDeletion?: { readonly threadTitle: string };
    } = {},
  ) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const resolved = resolveThreadTarget(target);
    if (!resolved) {
      if (opts.confirmDeletion && !keepsDeletedThreads(target.environmentId)) {
        const localApi = readLocalApi();
        if (localApi) {
          const copy = threadDeleteConfirmCopy(opts.confirmDeletion.threadTitle, null);
          const confirmation = await settlePromise(() =>
            localApi.dialogs.confirm(copy.message, copy.options),
          );
          if (confirmation._tag === "Failure") return confirmation;
          if (!confirmation.value) return AsyncResult.success(undefined);
          const revokedFailure = threadOperationFailure(target);
          if (revokedFailure) return revokedFailure;
        }
      }
      let threads = readEnvironmentThreadRefs(target.environmentId).flatMap((ref) => {
        const shell = readThreadShell(ref);
        return shell === null ? [] : [{ id: shell.id, lineage: shell.lineage }];
      });
      if (
        appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)
          ?.shellThreadFamilies
      ) {
        const family = await loadThreadFamily({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        });
        if (family._tag === "Success") threads = [...family.value.threads];
      }
      const result = await deleteThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      if (result._tag === "Success") {
        for (const ref of [
          target,
          ...threads
            .filter(
              (entry) =>
                entry.lineage.sideChat === true && entry.lineage.parentThreadId === target.threadId,
            )
            .map((entry) => scopeThreadRef(target.environmentId, entry.id)),
        ]) {
          releaseComposerDraftUploads(ref);
          clearComposerDraftForThread(ref);
          dismissComposerSendFailure(ref);
        }
        expireThreadUndos(target, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
        refreshArchivedThreadsForEnvironment(target.environmentId);
        clearTerminalUiState(target);
        clearDeletedThreadPanelState(target);
      }
      return result;
    }
    const { thread, threadRef } = resolved;
    const threads = readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
      const shell = readThreadShell(ref);
      return shell === null ? [] : [shell];
    });
    const threadProject = readProject({
      environmentId: threadRef.environmentId,
      projectId: thread.projectId,
    });
    const deletedIds =
      opts.deletedThreadKeys && opts.deletedThreadKeys.size > 0
        ? new Set<ThreadId>(
            [...opts.deletedThreadKeys].flatMap((threadKey) => {
              const ref = parseScopedThreadKey(threadKey);
              return ref && ref.environmentId === threadRef.environmentId ? [ref.threadId] : [];
            }),
          )
        : undefined;
    const survivingThreads =
      deletedIds && deletedIds.size > 0
        ? threads.filter((entry) => entry.id === threadRef.threadId || !deletedIds.has(entry.id))
        : threads;
    const environmentConfig = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(threadRef.environmentId);
    const keepsDeleted = environmentKeepsDeletedThreads(environmentConfig);
    // A kept thread restores with its worktree, and the server's cleanup rules decide the folder later.
    let orphanedWorktreePath = keepsDeleted
      ? null
      : getOrphanedWorktreePathForThread(survivingThreads, threadRef.threadId);
    // A shell that leaves idle subagent children out cannot prove nobody else uses the worktree,
    // so the server's list decides. A failed read keeps the worktree.
    if (orphanedWorktreePath !== null && environmentConfig?.shellThreadFamilies === true) {
      const occupants = await loadWorktreeThreadIds({
        environmentId: threadRef.environmentId,
        input: { worktreePath: orphanedWorktreePath },
      });
      if (
        occupants._tag !== "Success" ||
        occupants.value.threadIds.some(
          (threadId) => threadId !== threadRef.threadId && deletedIds?.has(threadId) !== true,
        )
      ) {
        orphanedWorktreePath = null;
      }
    }
    const displayWorktreePath = orphanedWorktreePath
      ? formatWorktreePathForDisplay(orphanedWorktreePath)
      : null;
    const localApi = readLocalApi();
    let canDeleteWorktree = false;
    if (
      orphanedWorktreePath !== null &&
      threadProject !== null &&
      !isScratchProject(threadProject, environmentConfig?.scratchWorkspaceRoot) &&
      localApi
    ) {
      const sessionResult = await loadSessionState(threadRef.environmentId);
      const permissionFailure = threadOperationFailure(threadRef);
      if (permissionFailure) return permissionFailure;
      canDeleteWorktree =
        sessionResult._tag === "Success" &&
        sessionGrantsScope(sessionResult.value, AuthSourceControlWriteScope);
    }
    let shouldDeleteWorktree = false;
    const environmentSettings = environmentConfig?.settings;
    const automaticWorktreeCleanup = environmentSettings
      ? resolveWorktreeCleanup(environmentSettings, thread.projectId).worktreeOnDelete
      : false;
    const askAboutWorktree = canDeleteWorktree && !automaticWorktreeCleanup;
    const deletion = opts.confirmDeletion;
    if (localApi && deletion && (!keepsDeleted || askAboutWorktree)) {
      const copy = threadDeleteConfirmCopy(
        deletion.threadTitle,
        askAboutWorktree
          ? { displayPath: displayWorktreePath ?? orphanedWorktreePath ?? "" }
          : null,
      );
      const confirmationResult = await settlePromise(() =>
        copy.checkbox
          ? localApi.dialogs.confirmWithCheckbox(copy.message, {
              ...copy.options,
              checkbox: copy.checkbox,
            })
          : localApi.dialogs
              .confirm(copy.message, copy.options)
              .then((confirmed) => ({ confirmed, checked: false })),
      );
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      if (!confirmationResult.value.confirmed) return AsyncResult.success(undefined);
      const revokedFailure = threadOperationFailure(target);
      if (revokedFailure) return revokedFailure;
      shouldDeleteWorktree = confirmationResult.value.checked;
    }

    if (thread.runtime !== null) {
      await stopThreadSession({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
    }

    const deletedThreadIds = deletedIds ?? new Set<ThreadId>();
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const shouldNavigateToFallback =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads,
      deletedThreadId: threadRef.threadId,
      deletedThreadIds,
      sortOrder: sidebarThreadSortOrder,
      now: new Date().toISOString(),
    });
    let navigatedDuringDelete = false;
    // The missing-thread redirect and the index draft replace this entry; any other history
    // action while the delete is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringDelete = true;
    });
    const deleteClaim = ThreadUndo.begin("delete", scopedThreadKey(threadRef));
    const deleteResult = await deleteThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).finally(stopWatchingHistory);
    if (deleteResult._tag === "Failure") {
      deleteClaim.finish();
      return deleteResult;
    }
    expireThreadUndos(threadRef, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    releaseComposerDraftUploads(threadRef);
    clearComposerDraftForThread(threadRef);
    dismissComposerSendFailure(threadRef);
    // The server deletes the thread's side chats with it.
    for (const entry of threads) {
      if (entry.lineage.sideChat !== true || entry.lineage.parentThreadId !== threadRef.threadId) {
        continue;
      }
      const sideChatRef = scopeThreadRef(threadRef.environmentId, entry.id);
      releaseComposerDraftUploads(sideChatRef);
      clearComposerDraftForThread(sideChatRef);
      dismissComposerSendFailure(sideChatRef);
    }
    clearProjectDraftThreadById(
      scopeProjectRef(threadRef.environmentId, thread.projectId),
      threadRef,
    );
    clearTerminalUiState(threadRef);
    clearDeletedThreadPanelState(threadRef);

    if (keepsDeleted) {
      showThreadUndoNotice({
        action: "Deleted",
        title: thread.title,
        claim: deleteClaim,
        undo: async () => {
          const restored = await restoreDeletedThread({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          });
          if (restored._tag === "Success" && shouldNavigateToFallback) {
            await settlePromise(() =>
              router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              }),
            );
          }
          return restored;
        },
        failureTitle: "无法撤销删除",
      });
    } else {
      deleteClaim.finish();
    }

    if (shouldNavigateToFallback && !navigatedDuringDelete) {
      const fallbackThread = fallbackThreadId
        ? readThreadShell(scopeThreadRef(threadRef.environmentId, fallbackThreadId))
        : null;
      await navigateAfterThreadDeletion(() =>
        fallbackThread
          ? router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
              ),
              replace: true,
            })
          : router.navigate({ to: "/", replace: true }),
      );
    }

    if (!shouldDeleteWorktree || !orphanedWorktreePath || !threadProject) {
      return deleteResult;
    }

    const removeResult = readEnvironmentScope(threadRef.environmentId, AuthSourceControlWriteScope)
      ? await removeWorktree({
          environmentId: threadRef.environmentId,
          input: {
            cwd: threadProject.workspaceRoot,
            path: orphanedWorktreePath,
            force: true,
          },
        })
      : AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: "此连接已无法删除工作树。",
              requiredScope: AuthSourceControlWriteScope,
            }),
          ),
        );
    const refreshResult =
      removeResult._tag === "Success"
        ? await refreshVcsStatus({
            environmentId: threadRef.environmentId,
            input: { cwd: threadProject.workspaceRoot },
          })
        : null;
    const cleanupFailure =
      removeResult._tag === "Failure"
        ? removeResult
        : refreshResult?._tag === "Failure"
          ? refreshResult
          : null;
    if (cleanupFailure) {
      const removalFailed = removeResult._tag === "Failure";
      const error = squashAtomCommandFailure(cleanupFailure);
      const toast = describeWorktreeCleanupFailure({
        removalFailed,
        error,
        worktreePath: displayWorktreePath ?? orphanedWorktreePath,
      });
      console.error("Worktree cleanup failed after thread deletion", {
        threadId: threadRef.threadId,
        projectCwd: threadProject.workspaceRoot,
        worktreePath: orphanedWorktreePath,
        error,
      });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: toast.title,
          description: toast.description,
          data: { copyText: toast.detail },
        }),
      );
      // Cleanup has its own toast; reporting its failure would falsely imply deletion failed.
    }
    return deleteResult;
  };

  /** Batch delete across environments; mirrors deleteThread's local cleanup for every applied thread. */
  const deleteThreads = async (
    targets: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ThreadId }>,
  ): Promise<{
    readonly deletedKeys: ReadonlySet<string>;
    readonly failures: readonly string[];
  }> => {
    const failures: string[] = [];
    const deletedIds = new Set<ThreadId>();
    const appliedKeys = new Set<string>();
    const shellsByEnvironment = new Map<EnvironmentId, ReadonlyArray<EnvironmentThreadShell>>();
    const groups = new Map<EnvironmentId, ThreadId[]>();
    for (const target of targets) {
      const group = groups.get(target.environmentId);
      if (group) group.push(target.id);
      else groups.set(target.environmentId, [target.id]);
    }
    for (const [environmentId, threadIds] of groups) {
      const permissionFailure = threadOperationFailure(
        scopeThreadRef(environmentId, threadIds[0]!),
      );
      if (permissionFailure) {
        const error = squashAtomCommandFailure(permissionFailure);
        failures.push(error instanceof Error ? error.message : "发生错误。");
        continue;
      }
      shellsByEnvironment.set(
        environmentId,
        readEnvironmentThreadRefs(environmentId).flatMap((ref) => {
          const shell = readThreadShell(ref);
          return shell === null ? [] : [shell];
        }),
      );
      const result = await batchThreadsMutation({
        environmentId,
        input: { operation: "delete", threadIds },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) break;
        const error = squashAtomCommandFailure(result);
        failures.push(error instanceof Error ? error.message : "请求失败");
        continue;
      }
      for (const item of result.value.batch?.items ?? []) {
        if (item.status === "applied" || item.status === "deleted" || item.status === "not_found") {
          deletedIds.add(item.threadId);
          if (item.status === "applied") {
            appliedKeys.add(scopedThreadKey(scopeThreadRef(environmentId, item.threadId)));
          }
          continue;
        }
        const title =
          shellsByEnvironment.get(environmentId)?.find((shell) => shell.id === item.threadId)
            ?.title ?? item.threadId;
        if (item.status === "running") failures.push(`${title} 正在跑，未删除`);
        else if (item.status === "rejected") failures.push(`${title} 未处理`);
      }
    }

    if (deletedIds.size === 0) return { deletedKeys: deletedIds, failures };

    const deletedKeys = new Set<string>();
    const worktreeRemovals: Array<{
      environmentId: EnvironmentId;
      project: { readonly workspaceRoot: string };
      path: string;
      displayPath: string | null;
    }> = [];
    const currentRoute = getCurrentRouteThreadRef();
    let fallbackEnvironmentId: EnvironmentId | null = null;
    let fallbackThreadId: ThreadId | null = null;
    for (const [environmentId, threads] of shellsByEnvironment) {
      const environmentConfig = appAtomRegistry
        .get(environmentServerConfigsAtom)
        .get(environmentId);
      const environmentSettings = environmentConfig?.settings;
      const keepsDeleted = environmentKeepsDeletedThreads(environmentConfig);
      const localApi = readLocalApi();
      const surviving = threads.filter((entry) => !deletedIds.has(entry.id));
      const sessionResult = localApi == null ? null : await loadSessionState(environmentId);
      const canDeleteWorktree =
        sessionResult !== null &&
        sessionResult._tag === "Success" &&
        sessionGrantsScope(sessionResult.value, AuthSourceControlWriteScope);
      const pendingConfirm: Array<{
        project: { readonly workspaceRoot: string };
        path: string;
        displayPath: string | null;
      }> = [];
      for (const thread of threads) {
        if (!deletedIds.has(thread.id)) continue;
        const threadId = thread.id;
        const threadRef = scopeThreadRef(environmentId, threadId);
        expireThreadUndos(threadRef, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
        releaseComposerDraftUploads(threadRef);
        clearComposerDraftForThread(threadRef);
        dismissComposerSendFailure(threadRef);
        clearProjectDraftThreadById(scopeProjectRef(environmentId, thread.projectId), threadRef);
        clearTerminalUiState(threadRef);
        clearDeletedThreadPanelState(threadRef);
        deletedKeys.add(scopedThreadKey(threadRef));
        for (const entry of threads) {
          if (entry.lineage.sideChat !== true || entry.lineage.parentThreadId !== threadId) {
            continue;
          }
          const sideChatRef = scopeThreadRef(environmentId, entry.id);
          releaseComposerDraftUploads(sideChatRef);
          clearComposerDraftForThread(sideChatRef);
          dismissComposerSendFailure(sideChatRef);
        }
        if (currentRoute?.threadId === threadId && currentRoute.environmentId === environmentId) {
          fallbackEnvironmentId = environmentId;
          fallbackThreadId = getFallbackThreadIdAfterDelete({
            threads,
            deletedThreadId: threadId,
            deletedThreadIds: deletedIds,
            sortOrder: sidebarThreadSortOrder,
            now: new Date().toISOString(),
          });
        }
        // A kept thread restores with its worktree, and the server's cleanup rules decide the folder later.
        if (keepsDeleted) continue;
        const orphanedWorktreePath = getOrphanedWorktreePathForThread(surviving, threadId);
        if (orphanedWorktreePath === null) continue;
        const threadProject = readProject({
          environmentId,
          projectId: thread.projectId,
        });
        if (
          threadProject === null ||
          isScratchProject(threadProject, environmentConfig?.scratchWorkspaceRoot)
        )
          continue;
        let orphan: string | null = orphanedWorktreePath;
        if (environmentConfig?.shellThreadFamilies === true) {
          const occupants = await loadWorktreeThreadIds({
            environmentId,
            input: { worktreePath: orphanedWorktreePath },
          });
          if (
            occupants._tag !== "Success" ||
            occupants.value.threadIds.some(
              (occupant) => occupant !== threadId && !deletedIds.has(occupant),
            )
          ) {
            orphan = null;
          }
        }
        if (orphan === null) continue;
        const removal = {
          project: threadProject,
          path: orphan,
          displayPath: formatWorktreePathForDisplay(orphan),
        };
        if (
          environmentSettings !== undefined &&
          resolveWorktreeCleanup(environmentSettings, thread.projectId).worktreeOnDelete
        ) {
          worktreeRemovals.push({ environmentId, ...removal });
        } else if (canDeleteWorktree) {
          pendingConfirm.push(removal);
        }
      }
      refreshArchivedThreadsForEnvironment(environmentId);
      if (pendingConfirm.length > 0 && localApi != null) {
        const copy = batchWorktreeDeleteConfirmCopy(
          pendingConfirm.map((entry) => entry.displayPath ?? entry.path),
        );
        const confirmed = await localApi.dialogs.confirm(copy.message, copy.options);
        if (confirmed) {
          worktreeRemovals.push(
            ...pendingConfirm.map((removal) => ({ environmentId, ...removal })),
          );
        }
      }
    }

    if (fallbackEnvironmentId !== null) {
      const fallbackThread =
        fallbackThreadId !== null
          ? readThreadShell(scopeThreadRef(fallbackEnvironmentId, fallbackThreadId))
          : null;
      await navigateAfterThreadDeletion(() =>
        fallbackThread
          ? router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
              ),
              replace: true,
            })
          : router.navigate({ to: "/", replace: true }),
      );
    }

    const undoEntries = [...shellsByEnvironment].flatMap(([environmentId, threads]) =>
      keepsDeletedThreads(environmentId)
        ? threads.flatMap((thread) => {
            const threadRef = scopeThreadRef(environmentId, thread.id);
            const key = scopedThreadKey(threadRef);
            return appliedKeys.has(key)
              ? [
                  {
                    action: "Deleted" as const,
                    title: thread.title,
                    claim: ThreadUndo.begin("delete", key),
                    undo: () => restoreDeletedThread({ environmentId, threadId: thread.id }),
                    failureTitle: "无法撤销删除",
                  },
                ]
              : [];
          })
        : [],
    );
    showThreadUndoNotices(undoEntries);

    const refreshedCwds = new Set<string>();
    for (const removal of worktreeRemovals) {
      const removeResult = readEnvironmentScope(removal.environmentId, AuthSourceControlWriteScope)
        ? await removeWorktree({
            environmentId: removal.environmentId,
            input: {
              cwd: removal.project.workspaceRoot,
              path: removal.path,
              force: true,
            },
          })
        : AsyncResult.failure(
            Cause.fail(
              new EnvironmentAuthorizationError({
                message: "此连接已无法删除工作树。",
                requiredScope: AuthSourceControlWriteScope,
              }),
            ),
          );
      const refreshResult =
        removeResult._tag === "Success" && !refreshedCwds.has(removal.project.workspaceRoot)
          ? await refreshVcsStatus({
              environmentId: removal.environmentId,
              input: { cwd: removal.project.workspaceRoot },
            })
          : null;
      if (removeResult._tag === "Success") refreshedCwds.add(removal.project.workspaceRoot);
      const cleanupFailure =
        removeResult._tag === "Failure"
          ? removeResult
          : refreshResult?._tag === "Failure"
            ? refreshResult
            : null;
      if (cleanupFailure) {
        const error = squashAtomCommandFailure(cleanupFailure);
        const toast = describeWorktreeCleanupFailure({
          removalFailed: removeResult._tag === "Failure",
          error,
        });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: toast.title,
            description: toast.description,
            data: { copyText: toast.detail },
          }),
        );
      }
    }
    return { deletedKeys, failures };
  };

  /** Batch mark-unread; falls back to per-thread local marking while a server config is not loaded. */
  const markThreadsUnread = async (
    targets: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ThreadId }>,
  ): Promise<readonly string[]> => {
    const failures: string[] = [];
    const groups = new Map<EnvironmentId, ThreadId[]>();
    for (const target of targets) {
      const group = groups.get(target.environmentId);
      if (group) group.push(target.id);
      else groups.set(target.environmentId, [target.id]);
    }
    for (const [environmentId, threadIds] of groups) {
      if (!readEnvironmentServerConfigLoaded(environmentId)) {
        for (const threadId of threadIds) {
          markThreadUnread(scopeThreadRef(environmentId, threadId));
        }
        continue;
      }
      const result = await batchThreadsMutation({
        environmentId,
        input: { operation: "mark-unread", threadIds },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) break;
        const error = squashAtomCommandFailure(result);
        failures.push(error instanceof Error ? error.message : "请求失败");
        continue;
      }
      for (const item of result.value.batch?.items ?? []) {
        if (item.status === "rejected") {
          const title =
            readThreadShell(scopeThreadRef(environmentId, item.threadId))?.title ?? item.threadId;
          failures.push(`${title} 没有可标为未读的已完成轮次`);
        }
      }
    }
    return failures;
  };

  const unsettleThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    // reason "user" pins active until real activity, suppressing auto-settle.
    return unsettleThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  };

  const setThreadAutoSettle = async (target: ScopedThreadRef, enabled: boolean) => {
    if (!readEnvironmentSupportsAutoSettleOptOut(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadAutoSettleOptOutUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadAutoSettleMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, enabled },
    });
  };

  const sendPin = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const orderKey = opts.orderKey ?? topOfPinnedRunOrderKey();
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return pinThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        ...(orderKey !== undefined ? { orderKey } : {}),
      },
    });
  };

  const pinThread = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    const result = await sendPin(target, opts);
    if (result._tag === "Success") announce("已置顶 1 个会话");
    return result;
  };

  const unpinThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const thread = readThreadShell(target);
    const undoPlan = ThreadUndo.planThreadUndo("unpin", thread);
    const action = ThreadUndo.begin("pin", scopedThreadKey(target));
    const result = await unpinThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success" && action.isCurrent()) {
      showThreadUndoNotice({
        action: "Unpinned",
        title: thread?.title,
        claim: action,
        undo: () => runUndoPlan(target, undoPlan),
        failureTitle: "无法撤销取消置顶",
      });
    } else {
      action.finish();
    }
    return result;
  };

  const markCommanderThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadCommanderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const result = await markCommanderMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success") announce("已标成指挥");
    return result;
  };

  const unmarkCommanderThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadCommanderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const result = await unmarkCommanderMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success") announce("已取消指挥");
    return result;
  };

  const settleThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    // oxlint-disable-next-line react/purity -- runs in an event handler (oxc#27309)
    const nowIso = new Date().toISOString();
    const wokeAt = resolved ? threadWokeAt(resolved.thread, { now: nowIso }) : null;
    const undoPlan = ThreadUndo.planThreadUndo("settle", resolved?.thread);
    // An older unpin/snooze Undo would re-pin or re-snooze, and the server
    // treats either as a promotion that un-settles; settling supersedes them.
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    const action = ThreadUndo.begin("settle", scopedThreadKey(target));
    const result = await settleThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(target), wokeAt);
    }
    showThreadUndoNotice({
      action: "Settled",
      title: resolved?.thread.title,
      claim: action,
      undo: () => runUndoPlan(target, undoPlan),
      failureTitle: "无法撤销标为完成",
    });
    return result;
  };

  const reorderPinnedThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    return reorderPinnedThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const reorderActiveThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadActiveReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return reorderActiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const unsnoozeThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return unsnoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  };

  const snoozeThread = async (target: ScopedThreadRef, snoozedUntil: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    // oxlint-disable-next-line react/purity -- runs in an event handler (oxc#27309)
    const nowIso = new Date().toISOString();
    if (resolved && !canSnooze(resolved.thread, { now: nowIso })) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeBlockedError({
            environmentId: resolved.threadRef.environmentId,
            threadId: resolved.threadRef.threadId,
          }),
        ),
      );
    }
    const previousSnoozedUntil =
      resolved && effectiveSnoozed(resolved.thread, { now: nowIso })
        ? (resolved.thread.snoozedUntil ?? null)
        : null;
    const action = ThreadUndo.begin("snooze", scopedThreadKey(target));
    const result = await snoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    showThreadUndoNotice({
      action: "Snoozed",
      title: resolved?.thread.title,
      claim: action,
      undo: () =>
        previousSnoozedUntil !== null && Date.parse(previousSnoozedUntil) > Date.now()
          ? snoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, snoozedUntil: previousSnoozedUntil },
            })
          : runUndoPlan(target, ThreadUndo.planThreadUndo("snooze")),
      failureTitle: "无法取消暂缓",
    });
    return result;
  };

  const runUndoPlan = (target: ScopedThreadRef, plan: ThreadUndo.ThreadUndoPlan) =>
    ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        switch (step.action) {
          case "unsettle":
            return unsettleThread(target);
          case "unsnooze":
            return unsnoozeThread(target);
          case "pin":
            return sendPin(target, step.orderKey === undefined ? {} : { orderKey: step.orderKey });
          case "snooze":
            return snoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, snoozedUntil: step.snoozedUntil },
            });
        }
      },
      (result) => result._tag === "Success",
    );

  const confirmAndDeleteThread = async (target: ScopedThreadRef, knownTitle?: string) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const resolved = resolveThreadTarget(target);
    return deleteThread(target, {
      confirmDeletion: {
        threadTitle: resolved?.thread.title ?? knownTitle ?? "这个会话",
      },
    });
  };

  return {
    deleteThreads,
    markThreadsUnread,
    archiveThread,
    reopenArchivedThread,
    archiveThreads,
    unarchiveThread,
    deleteThread,
    confirmAndDeleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    markCommanderThread,
    unmarkCommanderThread,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    setThreadAutoSettle,
    turnThreadIntoProject: (target: ScopedThreadRef) =>
      createProjectFromThread({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }),
  };
}
