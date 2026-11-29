import type { ChildSummaryListItem } from "@t3tools/contracts";

import { issueNumberFromBranch } from "./threadHeaderMeta.logic";

const PHASE_RANK = { 卡住: 0, 在做: 1, 做完: 2 } as const;
const STOPPED_STATUSES: Readonly<Record<string, true>> = {
  cancelled: true,
  interrupted: true,
  rolled_back: true,
};

export interface ChildActivityRow {
  readonly item: ChildSummaryListItem;
  readonly issueNumber: number | null;
  readonly showRepo: boolean;
}

export interface ChildActivityModel {
  readonly rows: ReadonlyArray<ChildActivityRow>;
  readonly repos: ReadonlyArray<string>;
  readonly runningCount: number;
  readonly needsYouCount: number;
}

export function presentChildActivity(
  children: ReadonlyArray<ChildSummaryListItem>,
  repo: string | null,
): ChildActivityModel {
  const rows = children
    .filter((child) => repo === null || (child.repo ?? null) === repo)
    .toSorted(
      (left, right) =>
        PHASE_RANK[left.phase] - PHASE_RANK[right.phase] ||
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
        left.threadId.localeCompare(right.threadId),
    );
  let previousRepo: string | undefined;
  return {
    rows: rows.map((item) => {
      const showRepo = item.repo !== undefined && item.repo !== previousRepo;
      previousRepo = item.repo;
      return { item, issueNumber: issueNumberFromBranch(item.branch), showRepo };
    }),
    repos: [...new Set(children.flatMap((child) => (child.repo ? [child.repo] : [])))].sort(),
    runningCount: children.filter((child) => child.phase === "在做").length,
    needsYouCount: children.filter((child) => child.needsYou).length,
  };
}

/**
 * Reducer for the one open preview row. `null` is the no-subscription state: a preview — and with
 * it the child-detail query — exists only while the reducer holds that row's id.
 */
export function resolveChildPreviewTarget(
  current: string | null,
  threadId: string,
  open: boolean,
): string | null {
  if (open) return threadId;
  return current === threadId ? null : current;
}

export function childCorrectionDisabledReason(
  canOperate: boolean,
  status: string | null | undefined,
): string | null {
  if (!canOperate) return "没有这条子会话的写权限";
  if (status != null && STOPPED_STATUSES[status] === true) return "这条已经停了";
  return null;
}
