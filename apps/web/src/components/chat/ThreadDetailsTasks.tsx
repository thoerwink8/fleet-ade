import { useAtomValue } from "@effect/atom-react";
import type { ChildSummaryListItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import { deriveCompletedBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { BotIcon, MessagesSquareIcon, SquareIcon, TerminalIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveModelDisplayName } from "@t3tools/client-runtime/model-display";
import { providerInstanceInitials } from "@t3tools/client-runtime/state/provider-instance-display";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { useNowMinute } from "../../hooks/useNowMinute";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { deriveThreadPendingBackgroundTasks } from "../ChatView.logic";
import { useProjects, useQuietThreadShells, useThreadProjection } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { BackgroundTaskDetail } from "./BackgroundTaskDetail";
import { useChatCanvas } from "./ChatCanvasContext";
import { selectOpenDetailRow, useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import {
  backgroundWorkRowsFromChildren,
  backgroundWorkRowsFromCommands,
  backgroundWorkRowsFromSubagents,
  backgroundWorkCounts,
  backgroundWorkElapsedText,
  backgroundWorkHeading,
  backgroundWorkRepoLabel,
  backgroundWorkRepoOptions,
  backgroundWorkRowStatusWord,
  backgroundWorkSecondLineFor,
  applyChildSummaries,
  filterBackgroundWorkByRepo,
  isActiveBackgroundWork,
  presentBackgroundWorkSection,
  BACKGROUND_WORK_SCROLL_AFTER,
  type BackgroundWorkRowInput,
} from "./threadDetailsTasks.logic";

/** Reads a child summary row into the shape the section model wants. */
function childSessionOf(item: ChildSummaryListItem) {
  return {
    threadId: item.threadId,
    title: item.title ?? null,
    phase: item.phase,
    activity: item.activity,
    needsYou: item.needsYou,
    reason: item.reason,
    conclusion: item.conclusion,
    createdAtMs: item.createdAtMs,
    updatedAt: item.updatedAt,
    ...(item.repo === undefined ? {} : { repo: item.repo }),
    ...(item.environmentLabel === undefined ? {} : { environmentLabel: item.environmentLabel }),
    grandchildCount: item.grandchildCount,
    ...(item.agent === undefined ? {} : { agent: item.agent }),
    ...(item.stale === true ? { stale: true } : {}),
    ...(item.environmentId === undefined ? {} : { environmentId: item.environmentId }),
    goalSummary: item.goalSummary,
    ...(item.branch === undefined ? {} : { branch: item.branch }),
    revision: item.revision,
  };
}

const SOURCE_ICONS = {
  subagent: BotIcon,
  command: TerminalIcon,
  child: MessagesSquareIcon,
} as const;

function agentSlotInitial(row: BackgroundWorkRowInput): string | null {
  if (row.agentName === null) return null;
  // The session agent's first initial, the same letter the sidebar thread rows draw.
  return Array.from(providerInstanceInitials(row.agentName))[0] ?? null;
}

function statusDotClass(row: BackgroundWorkRowInput): string {
  switch (row.status) {
    case "running":
    case "pending":
      return "fa-dot fa-dot--running";
    case "waiting":
    case "needs_approval":
    case "needs_answer":
      return "fa-dot fa-dot--ring";
    case "failed":
      return "fa-dot fa-dot--error";
    default:
      return "fa-dot";
  }
}

/** Puts focus back on a row after its pane closes, so a keyboard user keeps their place. */
function focusTaskRow(rowId: string | null) {
  if (rowId === null) return;
  for (const element of document.querySelectorAll<HTMLElement>("[data-background-task-id]")) {
    if (element.dataset.backgroundTaskId === rowId) element.focus();
  }
}

function BackgroundTaskStopButton(props: {
  readonly row: BackgroundWorkRowInput;
  readonly environmentId: EnvironmentId;
  readonly stopping: boolean;
  readonly onStoppingStart: (id: string) => void;
  readonly onStoppingClear: (id: string) => void;
}) {
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });

  const { stop: target } = props.row;
  if (target === null) return null;

  const stop = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (props.stopping) return;
    props.onStoppingStart(props.row.id);
    const result =
      target.kind === "workflow"
        ? await stopWorkflow({
            environmentId: props.environmentId,
            input: { threadId: target.threadId, subagentId: target.subagentId },
          })
        : await interruptTurn({
            environmentId: props.environmentId,
            input: { threadId: target.threadId, subagentId: target.subagentId },
          });
    if (result._tag === "Failure") {
      // Failed stops roll back immediately; successful stops stay in "正在停止" until the
      // projection removes the row from active status.
      props.onStoppingClear(props.row.id);
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: target.kind === "workflow" ? "无法停止工作流" : "无法停止后台任务",
          description: failure instanceof Error ? failure.message : "这条后台任务还在运行。",
        }),
      );
    }
  };

  return (
    <button
      type="button"
      className="fa-icon-btn ade-touch-target"
      aria-label={props.stopping ? "正在停止" : `停止 ${props.row.title}`}
      disabled={props.stopping}
      onClick={(event) => void stop(event)}
    >
      <SquareIcon className="fa-ic fill-current" aria-hidden />
    </button>
  );
}

function BackgroundTaskRow(props: {
  readonly row: BackgroundWorkRowInput;
  readonly environmentId: EnvironmentId;
  readonly stopping: boolean;
  readonly onStoppingStart: (id: string) => void;
  readonly onStoppingClear: (id: string) => void;
  readonly onOpen: (row: BackgroundWorkRowInput, host: Element | null) => void;
  readonly selected: boolean;
  readonly detail: ReactNode;
}) {
  const { row } = props;
  const opens = row.source !== "command";
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const status = backgroundWorkRowStatusWord(row);
  const elapsed = backgroundWorkElapsedText(row, nowMs);
  const active = isActiveBackgroundWork(row.status);
  const stopping = active && props.stopping;
  const statusText = stopping ? "正在停止" : row.status === "running" ? null : status.label || null;
  const TypeIcon = SOURCE_ICONS[row.source];
  const initial = agentSlotInitial(row);
  // The status word leads the second line, so the first line keeps title, agent, time, and stop
  // at the 280px panel width. A running row shows no word; its dot says it.
  const secondLine = backgroundWorkSecondLineFor(row, nowMs, statusText);
  const secondLineNodes: ReactNode[] = (secondLine?.segments ?? []).map((segment) => (
    <span
      key={segment.key}
      className={cn(
        segment.status === true && "st",
        segment.status === true && !stopping && status.failed && "is-bad",
        segment.bad && "bad",
      )}
    >
      {segment.text}
    </span>
  ));
  const secondLineFull = secondLine?.text ?? "";
  return (
    <li>
      <div
        // A command has no thread or summary to open, so its row is a plain group, not a button.
        role={opens ? "button" : "group"}
        tabIndex={opens ? 0 : undefined}
        aria-label={row.title}
        className="fa-task"
        data-background-task
        data-background-task-status={row.status}
        data-background-task-id={row.id}
        data-selected={props.selected ? "" : undefined}
        data-static={opens ? undefined : ""}
        aria-expanded={opens ? props.selected : undefined}
        onClick={opens ? (event) => props.onOpen(row, event.currentTarget) : undefined}
        onKeyDown={
          opens
            ? (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  props.onOpen(row, event.currentTarget);
                }
              }
            : undefined
        }
      >
        <span className={cn("ty", status.failed && "is-bad")}>
          <TypeIcon className="fa-ic" aria-hidden />
        </span>
        <span className="t">
          <Tooltip>
            <TooltipTrigger render={<span className="x" />}>{row.title}</TooltipTrigger>
            <TooltipPopup side="top">{row.title}</TooltipPopup>
          </Tooltip>
        </span>
        <span className="end">
          {initial !== null ? (
            <span className="fa-agent" aria-hidden>
              {initial}
              <span className={statusDotClass(row)} />
            </span>
          ) : (
            <span className={statusDotClass(row)} aria-hidden />
          )}
          {elapsed !== null ? <span className="tm">{elapsed}</span> : null}
          {active ? (
            <BackgroundTaskStopButton
              row={row}
              environmentId={props.environmentId}
              stopping={stopping}
              onStoppingStart={props.onStoppingStart}
              onStoppingClear={props.onStoppingClear}
            />
          ) : null}
        </span>
        {secondLineNodes.length > 0 ? (
          <Tooltip>
            <TooltipTrigger render={<span className="sub" />}>{secondLineNodes}</TooltipTrigger>
            <TooltipPopup side="top">{secondLineFull}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {props.detail}
    </li>
  );
}

/**
 * The 后台任务 section: active and errored background work for this session, with non-failed
 * finished entries folded into a count. Reads the thread projection and child summaries directly.
 */
export function ThreadDetailsTasks(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const threadProjection = useThreadProjection(scopeThreadRef(props.environmentId, props.threadId));
  const projection = threadProjection?.projection ?? null;
  const canvas = useChatCanvas();
  const detailColumn = canvas?.detailColumnPlacement ?? null;
  const threadKey = scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId));
  const openRowId = useBackgroundTaskDetailStore(selectOpenDetailRow(threadKey));
  const toggleDetail = useBackgroundTaskDetailStore((state) => state.toggle);
  const closeDetail = useBackgroundTaskDetailStore((state) => state.close);
  const [columnHost, setColumnHost] = useState<Element | null>(null);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [completedOpen, setCompletedOpen] = useState(false);
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  const providersByEnvironment = useEnvironmentProviders();
  const projects = useProjects();
  // Only project ids are read here, so the quiet list: it does not change on every streamed turn.
  const shells = useQuietThreadShells();

  // The same roster the composer banner reads, so the count here and there agree.
  const pendingTasks = deriveThreadPendingBackgroundTasks(projection);
  // Pushed by the server: the whole list once, then only the rows that change.
  const childrenQuery = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandChildrenLive({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  // `null` is "no first frame yet", an empty list is "no children"; both show no counts.
  const children = childrenQuery.data ?? [];
  const childrenFailed = childrenQuery.error !== null && childrenQuery.error !== undefined;

  const sessionDriver =
    projection?.providerThreads.find(
      (entry) => entry.id === projection.thread.activeProviderThreadId,
    )?.driver ??
    projection?.providerThreads.at(-1)?.driver ??
    projection?.providerSessions.at(-1)?.driver ??
    null;
  const providers = providersByEnvironment.get(props.environmentId) ?? [];
  const instanceEntries = deriveProviderInstanceEntries(providers);
  const sessionInstanceEntry = instanceEntries.find(
    (entry) => entry.instanceId === projection?.thread.providerInstanceId,
  );
  const sessionAgentName =
    sessionInstanceEntry?.displayName ??
    (sessionDriver !== null ? (PROVIDER_DISPLAY_NAMES[sessionDriver] ?? sessionDriver) : null);

  const subagentRows = backgroundWorkRowsFromSubagents(projection?.subagents ?? [], {
    canOperateWorkflow,
    modelName: (subagent) =>
      resolveModelDisplayName({
        driverKind: subagent.driver,
        model: subagent.model,
        models: instanceEntries.find((entry) => entry.instanceId === subagent.providerInstanceId)
          ?.models,
      }),
  });
  const childSessions = children.map(childSessionOf);
  const folded = applyChildSummaries(subagentRows, childSessions);
  const finishedCommandTasks =
    projection === null
      ? []
      : deriveCompletedBackgroundWork({
          providerThreads: projection.providerThreads,
          activeProviderThreadId: projection.thread.activeProviderThreadId,
        });
  const commandRows = backgroundWorkRowsFromCommands(
    [...pendingTasks, ...finishedCommandTasks],
    sessionAgentName,
  );
  const childRows = backgroundWorkRowsFromChildren(childSessions, folded.used);
  // A local row names no repo of its own, so it takes its child thread's project, else this
  // session's, written as owner/name like the other computers' repos. A subagent that runs on
  // another computer keeps no repo until its summary arrives.
  const projectOf = (projectId: string | undefined) =>
    projects.find((entry) => entry.environmentId === props.environmentId && entry.id === projectId);
  const shellProjectId = (threadId: string | null) =>
    threadId === null
      ? undefined
      : shells.find((entry) => entry.environmentId === props.environmentId && entry.id === threadId)
          ?.projectId;
  const sessionRepo = backgroundWorkRepoLabel(projectOf(shellProjectId(props.threadId)));
  const allRows = [...folded.rows, ...commandRows, ...childRows].map((row) => {
    if (row.repo !== null || row.machine !== null) return row;
    if (row.source === "subagent" && row.childThreadId === null && row.summaryThreadId !== null) {
      return row;
    }
    return {
      ...row,
      repo: backgroundWorkRepoLabel(projectOf(shellProjectId(row.summaryThreadId))) ?? sessionRepo,
    };
  });
  const repoOptions = backgroundWorkRepoOptions(allRows);
  const activeRepo = repoFilter !== null && repoOptions.includes(repoFilter) ? repoFilter : null;
  const section = presentBackgroundWorkSection(
    filterBackgroundWorkByRepo(allRows, activeRepo, repoOptions),
  );
  // Only a commander session (one that has child sessions) counts running and waiting-on-you work
  // in its heading; the counts cover every row, not just the filtered ones.
  const heading =
    children.length > 0 ? backgroundWorkHeading(backgroundWorkCounts(allRows)) : "后台任务";
  const failureNote = childrenFailed ? "无法读取子会话" : null;
  const visibleRows = [...section.active, ...section.failed];

  // Keyed on every live row, not the filtered ones: a row the repo filter hides is still stopping.
  const liveRows = allRows.filter((row) => isActiveBackgroundWork(row.status));
  const activeRowKey = liveRows.map((row) => row.id).join("\n");
  // Stop markers end with the row's active state; a later row reusing the id must not inherit
  // 正在停止. Pruned during render (the derived-state pattern), not in an effect.
  const [prunedActiveKey, setPrunedActiveKey] = useState(activeRowKey);
  if (prunedActiveKey !== activeRowKey) {
    setPrunedActiveKey(activeRowKey);
    const activeIds = new Set(liveRows.map((row) => row.id));
    setStoppingIds((prev) => {
      const next = new Set([...prev].filter((id) => activeIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }

  const openDetailRow =
    openRowId === null ? undefined : allRows.find((row) => row.id === openRowId);
  // The pane sits beside the card when the canvas has room for it; otherwise it opens in the row.
  const column =
    openDetailRow !== undefined && detailColumn !== null && columnHost !== null
      ? { row: openDetailRow, placement: detailColumn, host: columnHost }
      : null;
  const rowGone = projection !== null && openRowId !== null && openDetailRow === undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the pane in the detail store once its row has left the roster
  useEffect(() => {
    if (rowGone) closeDetail(threadKey);
  }, [rowGone, closeDetail, threadKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pane never outlives its session: leaving drops the open row from the detail store
  useEffect(() => () => closeDetail(threadKey), [closeDetail, threadKey]);
  const paneOpen = openRowId !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Esc closes the pane from anywhere in the page, a document-level keydown listener
  useEffect(() => {
    if (!paneOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active !== null &&
        active !== document.body &&
        active.closest("[data-background-task-detail], [data-thread-details-tasks]") === null
      ) {
        return;
      }
      event.preventDefault();
      const store = useBackgroundTaskDetailStore.getState();
      const rowId = store.open?.rowId ?? null;
      store.close(threadKey);
      focusTaskRow(rowId);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [paneOpen, threadKey]);

  if (projection === null) return null;

  const markStopping = (id: string) =>
    setStoppingIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });

  const clearStopping = (id: string) =>
    setStoppingIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  const openRow = (row: BackgroundWorkRowInput, host: Element | null) => {
    setColumnHost(host?.closest("[data-chat-canvas]") ?? null);
    toggleDetail(threadKey, row.id);
  };
  const closeAndRestoreFocus = () => {
    const rowId = openRowId;
    closeDetail(threadKey);
    focusTaskRow(rowId);
  };
  const detailFor = (row: BackgroundWorkRowInput): ReactNode =>
    row.id === openRowId && column === null ? (
      <BackgroundTaskDetail
        row={row}
        environmentId={props.environmentId}
        parentThreadId={props.threadId}
        onClose={closeAndRestoreFocus}
        placement="inline"
      />
    ) : null;

  const scrollable = visibleRows.length > BACKGROUND_WORK_SCROLL_AFTER;
  const completedCount = section.completed.length;

  let rows: ReactNode;
  if (visibleRows.length === 0 && completedCount === 0) {
    rows = <li className="note">没有后台任务</li>;
  } else {
    rows = (
      <>
        {visibleRows.map((row) => (
          <BackgroundTaskRow
            key={row.id}
            row={row}
            environmentId={props.environmentId}
            stopping={stoppingIds.has(row.id)}
            onStoppingStart={markStopping}
            onStoppingClear={clearStopping}
            onOpen={openRow}
            selected={row.id === openRowId}
            detail={detailFor(row)}
          />
        ))}
        {completedCount === 0 ? null : (
          <>
            {completedOpen
              ? section.completed.map((row) => (
                  <BackgroundTaskRow
                    key={row.id}
                    row={row}
                    environmentId={props.environmentId}
                    stopping={false}
                    onStoppingStart={markStopping}
                    onStoppingClear={clearStopping}
                    onOpen={openRow}
                    selected={row.id === openRowId}
                    detail={detailFor(row)}
                  />
                ))
              : null}
            <li>
              <button
                type="button"
                className="note ade-touch-target"
                data-completed-count
                aria-expanded={completedOpen}
                onClick={() => setCompletedOpen((open) => !open)}
              >
                已完成 {completedCount}
              </button>
            </li>
          </>
        )}
      </>
    );
  }

  return (
    <section
      className="fa-sec"
      aria-labelledby="thread-details-tasks-heading"
      data-thread-details-tasks
    >
      {column !== null
        ? createPortal(
            <aside
              className="ade-task-detail-column"
              aria-label="任务详情"
              data-background-task-detail-column
              style={{
                right: column.placement.right,
                top: column.placement.y,
                width: column.placement.width,
                maxHeight: column.placement.height,
              }}
            >
              <BackgroundTaskDetail
                key={column.row.id}
                row={column.row}
                environmentId={props.environmentId}
                parentThreadId={props.threadId}
                onClose={closeAndRestoreFocus}
                placement="column"
              />
            </aside>,
            column.host,
          )
        : null}
      <div className="fa-sec__h" id="thread-details-tasks-heading">
        {heading}
      </div>
      <div className="fa-sec__b">
        {repoOptions.length > 0 ? (
          <div className="px-2 pb-2">
            <ToggleGroup
              aria-label="按仓筛选"
              variant="default"
              value={activeRepo === null ? [] : [activeRepo]}
              onValueChange={(value) => setRepoFilter(value[0] ?? null)}
              className="flex-wrap"
              data-background-task-repo-filter
            >
              {repoOptions.map((repo) => (
                <Toggle key={repo} value={repo} size="xs" variant="outline">
                  {repo}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
        ) : null}
        <ul
          aria-label="后台任务"
          data-background-task-list
          className={cn("m-0 list-none p-0", scrollable && "is-scrollable")}
        >
          {failureNote !== null ? <li className="note">{failureNote}</li> : null}
          {rows}
        </ul>
      </div>
    </section>
  );
}
