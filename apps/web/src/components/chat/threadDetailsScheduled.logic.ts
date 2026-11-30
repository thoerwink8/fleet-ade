import type { ScheduledTask, ThreadId } from "@t3tools/contracts";

import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";

export type ScheduledRowDetail =
  | { readonly kind: "next"; readonly at: string }
  | { readonly kind: "paused" }
  | { readonly kind: "schedule"; readonly text: string };

export interface ScheduledRow {
  readonly id: ScheduledTask["id"];
  readonly title: string;
  readonly enabled: boolean;
  readonly detail: ScheduledRowDetail;
}

export interface ScheduledGroup {
  readonly rows: ReadonlyArray<ScheduledRow>;
  readonly loadError: string | null;
}

function detailOf(task: ScheduledTask, timeZone: string | undefined): ScheduledRowDetail {
  if (!task.enabled) return { kind: "paused" };
  if (task.nextRunAt !== null) return { kind: "next", at: task.nextRunAt };
  return { kind: "schedule", text: scheduleLabel(task.schedule, timeZone, task.nextRunAt) };
}

/** The 定时 group of the session overview: this session's scheduled tasks, or null when it has none. */
export function presentScheduledGroup(input: {
  readonly tasks: ReadonlyArray<ScheduledTask> | undefined;
  readonly threadId: ThreadId;
  readonly error: string | null;
  readonly timeZone: string | undefined;
}): ScheduledGroup | null {
  const rows = (input.tasks ?? [])
    .filter((task) => task.threadId === input.threadId)
    .map((task) => ({
      id: task.id,
      title: task.title,
      enabled: task.enabled,
      detail: detailOf(task, input.timeZone),
    }));
  return rows.length === 0 && input.error === null ? null : { rows, loadError: input.error };
}
