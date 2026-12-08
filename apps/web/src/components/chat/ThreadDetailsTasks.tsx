import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { BotIcon, MessagesSquareIcon, SquareIcon, TerminalIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { providerInstanceInitials } from "@t3tools/client-runtime/state/provider-instance-display";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { useNowMinute } from "../../hooks/useNowMinute";
import { observeResize } from "../../lib/observeResize";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { BackgroundTaskDetail } from "./BackgroundTaskDetail";
import { useChatCanvas } from "./ChatCanvasContext";
import { selectOpenDetailRow, useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { useBackgroundWork } from "./useBackgroundWork";
import { useDetailPresentation, useThreadDetailsOverlay } from "./ThreadDetailsOverlay";
import {
  backgroundWorkElapsedText,
  backgroundWorkHeading,
  backgroundWorkRepoOptions,
  backgroundWorkRowStatusWord,
  backgroundWorkSecondLineFor,
  backgroundWorkShown,
  backgroundWorkTimelineTarget,
  backgroundWorkStopState,
  filterBackgroundWorkByRepo,
  isNarrowTaskSection,
  isActiveBackgroundWork,
  presentBackgroundWorkSection,
  BACKGROUND_WORK_SCROLL_AFTER,
  type BackgroundWorkRowInput,
} from "./threadDetailsTasks.logic";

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
    if (element.dataset.backgroundTaskId === rowId) element.focus({ preventScroll: true });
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
  // A stop reaches the computer that runs the session: its own for a child on another computer.
  const targetEnvironmentId =
    target?.kind === "thread" ? (target.environmentId ?? props.environmentId) : props.environmentId;
  const canOperate = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);
  const state = backgroundWorkStopState(props.row, { stopping: props.stopping, canOperate });
  if (target === null || state.kind === "none") return null;

  const stop = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (state.kind !== "ready") return;
    props.onStoppingStart(props.row.id);
    const result =
      target.kind === "workflow"
        ? await stopWorkflow({
            environmentId: props.environmentId,
            input: { threadId: target.threadId, subagentId: target.subagentId },
          })
        : target.kind === "thread"
          ? await interruptTurn({
              environmentId: targetEnvironmentId,
              input: { threadId: target.threadId },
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

  const button = (
    <button
      type="button"
      className="fa-icon-btn fa-touch"
      aria-label={
        state.kind === "stopping"
          ? "正在停止"
          : state.kind === "needs-write"
            ? `停止 ${props.row.title}（${state.reason}）`
            : `停止 ${props.row.title}`
      }
      disabled={state.kind !== "ready"}
      onClick={(event) => void stop(event)}
    >
      <SquareIcon className="fa-ic fill-current" aria-hidden />
    </button>
  );
  // A disabled button raises no pointer events, so its tooltip hangs on a wrapper.
  return state.kind === "needs-write" ? (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{button}</TooltipTrigger>
      <TooltipPopup side="top">{state.reason}</TooltipPopup>
    </Tooltip>
  ) : (
    button
  );
}

function BackgroundTaskRow(props: {
  readonly row: BackgroundWorkRowInput;
  readonly environmentId: EnvironmentId;
  readonly stopping: boolean;
  readonly onStoppingStart: (id: string) => void;
  readonly onStoppingClear: (id: string) => void;
  readonly onOpen: (row: BackgroundWorkRowInput) => void;
  readonly selected: boolean;
  /** The section is narrower than `NARROW_TASK_SECTION_WIDTH`: the row sets itself in three lines. */
  readonly narrow: boolean;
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
  const segmentNode = (segment: NonNullable<typeof secondLine>["segments"][number]) => (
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
  );
  const segments = secondLine?.segments ?? [];
  // In a narrow section the status word moves up beside the agent and the time, and the second
  // line keeps the rest (without the " · " that joined it to the word).
  const statusSegment = props.narrow
    ? segments.find((segment) => segment.status === true)
    : undefined;
  const secondLineNodes: ReactNode[] = (
    statusSegment === undefined
      ? segments
      : segments.filter(
          (segment, index) => segment !== statusSegment && !(index === 1 && segment.text === " · "),
        )
  ).map(segmentNode);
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
        onClick={opens ? () => props.onOpen(row) : undefined}
        onKeyDown={
          opens
            ? (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  props.onOpen(row);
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
          {statusSegment === undefined ? null : segmentNode(statusSegment)}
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
  const {
    projection,
    rows: allRows,
    childCount,
    childrenFailed,
    counts,
  } = useBackgroundWork(props.environmentId, props.threadId);
  const canvas = useChatCanvas();
  const overlay = useThreadDetailsOverlay();
  const presentation = useDetailPresentation(overlay?.overview ?? "card");
  const threadKey = scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId));
  const openRowId = useBackgroundTaskDetailStore(selectOpenDetailRow(threadKey));
  const toggleDetail = useBackgroundTaskDetailStore((state) => state.toggle);
  const closeDetail = useBackgroundTaskDetailStore((state) => state.close);
  // The chat canvas the column is drawn into: the inline card lives in it, the drawer does not.
  const [canvasHost, setCanvasHost] = useState<Element | null>(null);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [completedOpen, setCompletedOpen] = useState(false);
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  const headingRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const loaded = projection !== null;
  const shown = loaded && (backgroundWorkShown(allRows) || childrenFailed);
  const [narrow, setNarrow] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the section's width and records whether its rows use the narrow layout
  useLayoutEffect(() => {
    const element = sectionRef.current;
    if (!shown || element === null) return;
    const measure = () => setNarrow(isNarrowTaskSection(element.clientWidth));
    measure();
    return observeResize(element, measure);
  }, [shown]);

  const repoOptions = backgroundWorkRepoOptions(allRows);
  const activeRepo = repoFilter !== null && repoOptions.includes(repoFilter) ? repoFilter : null;
  const section = presentBackgroundWorkSection(
    filterBackgroundWorkByRepo(allRows, activeRepo, repoOptions),
  );
  // Only a commander session (one that has child sessions) counts running and waiting-on-you work
  // in its heading; the counts cover every row, not just the filtered ones.
  const heading = childCount > 0 ? backgroundWorkHeading(counts) : "后台任务";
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
  // Beside the card when the canvas has room; otherwise over the overview, in its own frame.
  const detailColumn = canvas?.detailColumnPlacement ?? null;
  const column =
    presentation === "column" &&
    openDetailRow !== undefined &&
    detailColumn !== null &&
    canvasHost !== null
      ? { row: openDetailRow, placement: detailColumn, host: canvasHost }
      : null;
  const cover =
    presentation !== "column" && openDetailRow !== undefined && overlay?.host != null
      ? { row: openDetailRow, host: overlay.host }
      : null;
  // A detail never follows a change of session. Unmounting alone does not close it: the overview
  // remounts when the window changes size, and the detail goes with it into the new layout.
  const previousThreadKey = useRef(threadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the open row of the session just left from the detail store
  useEffect(() => {
    if (previousThreadKey.current === threadKey) return;
    closeDetail(previousThreadKey.current);
    previousThreadKey.current = threadKey;
  }, [threadKey, closeDetail]);
  const rowGone = projection !== null && openRowId !== null && openDetailRow === undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the pane in the detail store once its row has left the roster
  useEffect(() => {
    if (rowGone) closeDetail(threadKey);
  }, [rowGone, closeDetail, threadKey]);
  const revealRequested = useBackgroundTaskDetailStore((state) => state.reveal === threadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the header count's request to bring this section into view, which may be made before the section mounts
  useLayoutEffect(() => {
    const headingElement = headingRef.current;
    if (!revealRequested || !loaded || headingElement === null) return;
    if (!useBackgroundTaskDetailStore.getState().takeReveal(threadKey)) return;
    headingElement.scrollIntoView({ block: "start" });
    headingElement.focus({ preventScroll: true });
  }, [revealRequested, loaded, threadKey]);
  // Whichever way a pane closes, focus that had been inside it comes back to its row. This runs
  // after the commit: a detail that covered the overview made the overview inert until now.
  const openRowRef = useRef(openRowId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts focus back on the row once its pane has closed and removed the focused control
  useLayoutEffect(() => {
    const previous = openRowRef.current;
    openRowRef.current = openRowId;
    if (previous === null || openRowId !== null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.closest("[data-background-task]")) {
      return;
    }
    if (active?.closest("input, textarea, [contenteditable]")) return;
    focusTaskRow(previous);
  }, [openRowId]);
  const paneOpen = openRowId !== null;
  // The drawer's own dialog closes the full-screen detail on Esc (it must not also close the
  // drawer), so only the other two presentations listen here.
  const escapeHere = presentation !== "fullscreen";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Esc closes the pane from anywhere in the page, a document-level keydown listener
  useEffect(() => {
    if (!paneOpen || !escapeHere) return;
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
  }, [paneOpen, escapeHere, threadKey]);

  if (projection === null || (!backgroundWorkShown(allRows) && !childrenFailed)) return null;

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

  const openRow = (row: BackgroundWorkRowInput) => {
    const target = backgroundWorkTimelineTarget(row);
    const timeline = canvas?.timeline ?? null;
    if (target !== null && timeline !== null && timeline.reveal(target)) return;
    toggleDetail(threadKey, row.id);
  };
  const closeAndRestoreFocus = () => {
    const rowId = openRowId;
    closeDetail(threadKey);
    focusTaskRow(rowId);
  };
  const scrollable = visibleRows.length > BACKGROUND_WORK_SCROLL_AFTER;
  const completedCount = section.completed.length;

  const rows = (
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
          narrow={narrow}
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
                  narrow={narrow}
                />
              ))
            : null}
          <li>
            <button
              type="button"
              className="note fa-touch"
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

  return (
    <section
      ref={(element) => {
        sectionRef.current = element;
        setCanvasHost(element?.closest("[data-chat-canvas]") ?? null);
      }}
      className="fa-sec"
      data-narrow={narrow ? "" : undefined}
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
      {cover !== null
        ? createPortal(
            <div
              role="region"
              aria-label="任务详情"
              className="ade-task-detail-cover"
              data-background-task-detail-cover={presentation}
            >
              <BackgroundTaskDetail
                key={cover.row.id}
                row={cover.row}
                environmentId={props.environmentId}
                parentThreadId={props.threadId}
                onClose={closeAndRestoreFocus}
                placement={presentation}
              />
            </div>,
            cover.host,
          )
        : null}
      <div
        ref={headingRef}
        className="fa-sec__h"
        id="thread-details-tasks-heading"
        tabIndex={-1}
        data-thread-details-tasks-heading
      >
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
