import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { CalendarClockIcon } from "lucide-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { ScheduledRelativeLabel } from "../settings/ScheduledTasksSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  presentScheduledGroup,
  type ScheduledRow,
  type ScheduledRowDetail,
} from "./threadDetailsScheduled.logic";

function detailText(detail: ScheduledRowDetail) {
  switch (detail.kind) {
    case "next":
      return (
        <>
          下一次 <ScheduledRelativeLabel value={detail.at} />
        </>
      );
    case "paused":
      return "已暂停";
    case "schedule":
      return detail.text;
  }
}

/**
 * The 定时 group under 后台任务: this session's scheduled tasks. It reuses the 后台任务 section's
 * styles through the same data attribute, and is not counted in that section's heading.
 */
export function ThreadDetailsScheduled(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canOperate = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread scheduled task toggle",
  });
  const navigate = useNavigate();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const group = presentScheduledGroup({
    tasks: tasksQuery.data?.tasks,
    threadId: props.threadId,
    error: tasksQuery.error,
    timeZone: tasksQuery.data?.timeZone,
  });
  if (group === null) return null;

  const openTask = (row: ScheduledRow) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId: props.environmentId, taskId: row.id },
    });

  const toggleEnabled = async (row: ScheduledRow, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(row.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: row.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "无法更新定时任务",
          description: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };

  return (
    <section
      className="fa-sec"
      aria-labelledby="thread-details-scheduled-heading"
      data-thread-details-tasks
      data-thread-details-scheduled
    >
      <div className="fa-sec__h" id="thread-details-scheduled-heading">
        定时
      </div>
      <div className="fa-sec__b">
        <ul
          aria-label="定时任务"
          data-thread-details-scheduled-list
          className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0"
        >
          {group.rows.map((row) => (
            <li key={row.id}>
              <div
                role="button"
                tabIndex={0}
                aria-label={row.title}
                className="fa-task"
                data-scheduled-task-id={row.id}
                onClick={() => openTask(row)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openTask(row);
                  }
                }}
              >
                <span className="ty">
                  <CalendarClockIcon className="fa-ic" aria-hidden />
                </span>
                <span className="t">
                  <Tooltip>
                    <TooltipTrigger render={<span className="x" />}>{row.title}</TooltipTrigger>
                    <TooltipPopup side="top">{row.title}</TooltipPopup>
                  </Tooltip>
                </span>
                <span className="end">
                  {/* The switch is its own control: a press on it must not open the editor. */}
                  <span
                    className="inline-flex"
                    role="presentation"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Switch
                      checked={row.enabled}
                      disabled={!canOperate || busyTaskId !== null}
                      aria-label={row.enabled ? `暂停 ${row.title}` : `恢复 ${row.title}`}
                      onCheckedChange={(enabled) => void toggleEnabled(row, enabled)}
                    />
                  </span>
                </span>
                <span className="sub">{detailText(row.detail)}</span>
              </div>
            </li>
          ))}
        </ul>
        {group.loadError !== null ? (
          <p className="px-2.5 py-1.5 text-2xs text-destructive">
            无法加载定时任务：{group.loadError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
