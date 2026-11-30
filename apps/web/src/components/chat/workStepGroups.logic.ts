import { summarizeToolGroup } from "@t3tools/client-runtime/work-log/presentation";
import { workEntryDisplayIndicatesToolFailure, type WorkLogEntry } from "../../session-logic";

/**
 * Consecutive action steps (commands, reads, edits, searches, other tool calls) read as one group.
 * Thinking never opens or closes a group; only a message the assistant wrote for the user does,
 * and the timeline derivation already ends a group at any non-step entry.
 */

/** Steps are ordered by when they started, so parallel tool calls keep a stable order. */
export function orderStepsByStart<T extends { readonly createdAt: string }>(
  steps: ReadonlyArray<T>,
): T[] {
  return steps
    .map((step, index) => ({ step, index, startedAt: Date.parse(step.createdAt) }))
    .toSorted((a, b) => {
      const byStart =
        Number.isFinite(a.startedAt) && Number.isFinite(b.startedAt)
          ? a.startedAt - b.startedAt
          : 0;
      return byStart !== 0 ? byStart : a.index - b.index;
    })
    .map(({ step }) => step);
}

/** Failed action steps: shown on their own line even while the group is collapsed. */
export function failedActionSteps(steps: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  return steps.filter(
    (step) => step.itemType !== "reasoning" && workEntryDisplayIndicatesToolFailure(step),
  );
}

export interface WorkStepGroupSummary {
  /** The group title, such as 「运行了 5 条命令，1 条失败」. */
  readonly title: string;
  readonly failedSteps: WorkLogEntry[];
}

export function summarizeWorkStepGroup(steps: ReadonlyArray<WorkLogEntry>): WorkStepGroupSummary {
  const failedSteps = failedActionSteps(steps);
  const { summary } = summarizeToolGroup(steps);
  const title =
    failedSteps.length > 0 && !summary.includes("失败")
      ? `${summary}，${failedSteps.length} 条失败`
      : summary;
  return { title, failedSteps };
}
