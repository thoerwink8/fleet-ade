import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts";

import type { SidebarThreadSummary } from "../types";
import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  firstValidTimestampMs,
  isSidebarLiveWorking,
  orderItemsByPreferredIds,
  resolveSidebarReorderableThreadKeys,
  resolveSidebarThreadState,
  resolveThreadLastVisitedAt,
  sortCommanderThreadsForSidebar,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  splitSidebarThreadsByConnection,
  type SidebarSection,
  type ThreadAttention,
} from "./Sidebar.logic";

export const inboxReturns = createInboxReturnTracker();

export type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

export interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly nestedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  /** Threads on these computers are listed in the disconnected column, not in the sections. */
  readonly disconnectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend
  // on the clock, so the minute tick, the precise snooze-wake tick and the inbox
  // tracker's expiry version are inputs: a new key repartitions.
  readonly clockKey: string;
  readonly routeRowThreadKey: string | null;
  readonly lastVisitedAtById: Readonly<Record<string, string | undefined>>;
}

export interface SidebarAttentionEntry extends ThreadAttention {
  /** The open thread keeps its row until the route leaves, without counting. */
  readonly demoted: boolean;
}

export function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    nestedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
    routeRowThreadKey,
    lastVisitedAtById,
  } = input;
  const preciseNow = new Date().toISOString();
  const listed = filterSidebarV2VisibleThreads(
    threads,
    scopedProjectKeys,
    nestedUnderParent,
    routeRowThreadKey,
  );
  // One split feeds every section, count and header, so they cannot disagree about a row.
  const { connected: visible, disconnected: disconnectedRows } = splitSidebarThreadsByConnection(
    listed,
    input.disconnectedEnvironmentIds,
  );
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const commander: EnvironmentThreadShell[] = [];
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isSidebarLiveWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const attention: EnvironmentThreadShell[] = [];
  const attentionByKey = new Map<string, SidebarAttentionEntry>();
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const state = resolveSidebarThreadState({
        thread,
        lastVisitedAt: resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          lastVisitedAtById[threadKey],
        ),
        isRoute: routeRowThreadKey === threadKey,
        configLoaded,
        workingShelfEnabled,
        isWorkingGrace: workingShelfEnabled && inboxObservation.isWorking(thread),
        now: preciseNow,
      });
      if (state.section === "attention" && state.attention !== null) {
        attention.push(thread);
        attentionByKey.set(threadKey, state.attention);
        draggableThreadKeys.delete(threadKey);
        activeReorderableThreadKeys.delete(threadKey);
        continue;
      }
      (state.section === "commander"
        ? commander
        : state.section === "snoozed"
          ? snoozed
          : state.section === "settled"
            ? settled
            : state.section === "pinned"
              ? pinned
              : state.section === "working"
                ? working
                : active
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedCommander = sortCommanderThreadsForSidebar(commander);
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : workingShelfEnabled
      ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
      : sortThreadsForSidebar(active);
  return {
    commanderThreads: sortedCommander,
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    attentionThreads: attention.toSorted((left, right) => {
      const leftEntry = attentionByKey.get(threadShellKey(left))!;
      const rightEntry = attentionByKey.get(threadShellKey(right))!;
      const rankDelta =
        (leftEntry.demoted ? 2 : leftEntry.blocking ? 0 : 1) -
        (rightEntry.demoted ? 2 : rightEntry.blocking ? 0 : 1);
      if (rankDelta !== 0) return rankDelta;
      return (
        firstValidTimestampMs(right.latestRun?.completedAt ?? null, right.updatedAt) -
        firstValidTimestampMs(left.latestRun?.completedAt ?? null, left.updatedAt)
      );
    }),
    attentionByKey,
    workingThreads: sortWorkingThreadsBySend(working),
    snoozedThreads: snoozed.toSorted(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil ?? null) -
        firstValidTimestampMs(right.snoozedUntil ?? null),
    ),
    settledThreads: sortSettledThreads(settled),
    disconnectedThreads: disconnectedRows,
    visibleThreads: listed,
    snoozeNow: preciseNow,
  };
}
