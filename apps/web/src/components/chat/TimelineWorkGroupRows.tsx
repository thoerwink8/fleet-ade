import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { WorkLogButton, WorkLogList, WorkLogRow } from "./WorkLog";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts";
import { type ToolActivityIcon } from "@t3tools/contracts";
import { tickTextContent } from "~/lib/tickTextContent";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { memo, use, useEffect, useState, type ReactNode } from "react";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { ChevronRightIcon, Minimize2Icon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  liveWorkEntryLabel,
  workEntryIsVisibleInGroup,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import {
  TimelineRowCtx,
  TimelineRowActivityCtx,
  WorkGroupViewCtx,
  type TimelineWorkEntry,
  type TimelineRow,
} from "./timelineRowContext";
import { TimelineRowTimestamp, ActivityShimmerOverlay } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolIconAcceptsTint,
  type WorkEntryIconName,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  useThreadReadTarget,
  threadReadLabel,
  ThreadReadLabel,
  ReasoningTraceContent,
  SimpleWorkEntryRow,
} from "./TimelineWorkEntryRow";
import {
  THINKING_PREVIEW_PLUGINS,
  THOUGHT_PREVIEW_PLUGINS,
  THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  toolGroupSummaryIconName,
  workEntryIconName,
} from "./TimelineWorkEntryRow.logic";
import {
  formatAgentOutputSilence,
  formatWorkingTimerNow,
  thinkingRowPresentation,
} from "./TimelineWorkGroupRows.logic";
import { describeWorkStep, formatCoarseElapsed } from "./workStepSentence.logic";

export const WorkGroupSection = memo(function WorkGroupSection({
  anchorKey,
  disclosureAnchorKey = anchorKey,
  groupedEntries,
  isExpandedToolGroup,
  displayLabel,
}: {
  anchorKey: string;
  disclosureAnchorKey?: string;
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
  isExpandedToolGroup: boolean;
  displayLabel?: string | undefined;
}) {
  const {
    workspaceRoot,
    routeThreadKey,
    onToggleWorkEntry,
    onWorkEntryContentReady,
    pendingApprovals,
  } = use(TimelineRowCtx);
  const nonEmptyEntries = groupedEntries.filter((entry) => {
    const item = entry.projectedItem?.item;
    return (
      (item?.type === "approval_request" && pendingApprovals.has(item.requestId)) ||
      workEntryIsVisibleInGroup(entry, isExpandedToolGroup)
    );
  });

  if (nonEmptyEntries.length === 0) return null;
  if (isExpandedToolGroup && nonEmptyEntries.every((entry) => entry.itemType === "reasoning")) {
    return <ReasoningTraceContent entries={nonEmptyEntries} />;
  }
  if (isExpandedToolGroup) {
    return (
      <ExpandedWorkGroupEntries
        key={`${routeThreadKey}:${anchorKey}`}
        disclosureAnchorKey={disclosureAnchorKey}
        entries={nonEmptyEntries}
        workspaceRoot={workspaceRoot}
      />
    );
  }

  return (
    <section aria-label="活动">
      {nonEmptyEntries.map((workEntry) => (
        <SimpleWorkEntryRow
          key={workEntry.id}
          workEntry={workEntry}
          workspaceRoot={workspaceRoot}
          displayLabel={displayLabel}
          onToggleEntry={(collapsed) =>
            onToggleWorkEntry(disclosureAnchorKey, collapsed, workEntry.id)
          }
          onContentReady={() => onWorkEntryContentReady?.(disclosureAnchorKey, workEntry.id)}
        />
      ))}
    </section>
  );
});

function WorkingTimer({ createdAt }: { createdAt: string }) {
  return (
    <span
      ref={tickTextContent(() => formatWorkingTimerNow(createdAt), true)}
      className="tabular-nums"
    />
  );
}

/**
 * Time used since the turn began, in whole minutes. It reads the shared second tick but writes the
 * DOM only when the words change, so it repaints once a minute yet turns over exactly 60 seconds
 * after the turn began, whatever second of the clock minute that was.
 */
function LiveElapsed({ startIso }: { startIso: string }) {
  return (
    <span
      ref={tickTextContent((nowMs) => formatCoarseElapsed(startIso, nowMs), true)}
      className="tabular-nums"
    />
  );
}

/** Follows the live label inline: `· time used`, an optional note, and the step list's toggle. */
function LiveStatusTail({
  startIso,
  expanded,
  expandable,
  children,
}: {
  startIso: string | null;
  expanded: boolean;
  expandable: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      {startIso ? (
        <span className="shrink-0 text-meta text-muted-foreground tabular-nums before:me-1.5 before:content-['·']">
          <WorkingTimer createdAt={startIso} />
        </span>
      ) : null}
      {children}
      {expandable ? (
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground opacity-75",
            expanded && "rotate-90",
          )}
        />
      ) : null}
    </>
  );
}

const LIVE_DOT_RING = [
  [3, 3],
  [8, 3],
  [13, 3],
  [13, 8],
  [13, 13],
  [8, 13],
  [3, 13],
  [3, 8],
] as const;

/** 3×3 dots: waiting for the model pulses the centre, thinking walks the ring. */
function LiveDotsGlyph({ waiting, animated }: { waiting: boolean; animated: boolean }) {
  const ringAnimated = animated && !waiting;
  return (
    <svg
      ref={animated ? observeVisibleAnimation : undefined}
      viewBox="0 0 16 16"
      aria-hidden
      className={cn("size-3.5 shrink-0", waiting ? "text-muted-foreground" : "text-info")}
    >
      {LIVE_DOT_RING.map(([cx, cy], index) => (
        <circle
          key={`${cx}-${cy}`}
          cx={cx}
          cy={cy}
          r={1.4}
          fill="currentColor"
          className={ringAnimated ? "live-dot-ring" : "opacity-25"}
          style={ringAnimated ? { animationDelay: `${index * 0.2}s` } : undefined}
        />
      ))}
      <circle
        cx={8}
        cy={8}
        r={1.4}
        fill="currentColor"
        className={animated && waiting ? "live-dot-pulse" : "opacity-25"}
      />
    </svg>
  );
}

const FIRST_PAINT_STEP_COUNT = 20;
const STEP_CHUNK_SIZE = 12;

function ExpandedWorkGroupEntries({
  disclosureAnchorKey,
  entries,
  workspaceRoot,
}: {
  disclosureAnchorKey: string;
  entries: TimelineWorkEntry[];
  workspaceRoot: string | undefined;
}) {
  const {
    workGroupViewState: viewState,
    onToggleWorkEntry,
    onWorkEntryContentReady,
  } = use(TimelineRowCtx);
  const groupView = {
    state: viewState,
    onToggleEntry: (collapsed: boolean, entryId: string) =>
      onToggleWorkEntry(disclosureAnchorKey, collapsed, entryId),
    onContentReady: (entryId: string) => onWorkEntryContentReady?.(disclosureAnchorKey, entryId),
  };

  // The first rows paint at once and the rest follow in chunks, so opening a group of hundreds of
  // steps never runs as one long task.
  const [shownCount, setShownCount] = useState(FIRST_PAINT_STEP_COUNT);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paces a long group's rows into chunks so opening it never blocks input
  useEffect(() => {
    if (shownCount >= entries.length) return;
    const timer = setTimeout(() => setShownCount((count) => count + STEP_CHUNK_SIZE), 0);
    return () => clearTimeout(timer);
  }, [shownCount, entries.length]);
  const shownEntries = shownCount >= entries.length ? entries : entries.slice(0, shownCount);
  // The group's rows join the timeline's own scroll: no inner scroller, so a phone has one scroll.
  return (
    <WorkGroupViewCtx value={groupView}>
      <WorkLogList>
        <section
          role="region"
          aria-label="工具调用"
          data-tool-group-list
          className="flex flex-col gap-rhythm-seam"
        >
          {shownEntries.map((entry) => (
            <SimpleWorkEntryRow key={entry.id} workEntry={entry} workspaceRoot={workspaceRoot} />
          ))}
        </section>
      </WorkLogList>
    </WorkGroupViewCtx>
  );
}

export function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { isCompacting, isPreparingWorktree, backgroundWorktreeSetup } =
    use(TimelineRowActivityCtx);
  const compacting = row.compacting === true || isCompacting;
  // The live status line carries the time, but the background-setup chip lives only here.
  const hideTimer = row.statusMerged === true && !compacting && !isPreparingWorktree;
  if (hideTimer && !backgroundWorktreeSetup) return null;
  const shimmer = isPreparingWorktree || compacting;
  const label = hideTimer ? null : isPreparingWorktree ? (
    "正在设置工作树…"
  ) : compacting ? (
    <CompactingLabel createdAt={row.createdAt} />
  ) : row.createdAt ? (
    <LiveElapsed startIso={row.createdAt} />
  ) : (
    "运行中"
  );
  return (
    <div className="border-b border-border/60 pb-2 pt-1">
      <div className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
        {label ? (
          <span
            ref={shimmer ? observeVisibleAnimation : undefined}
            className="relative shrink-0 overflow-hidden whitespace-nowrap"
          >
            {label}
            {shimmer ? <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay> : null}
          </span>
        ) : null}
        {backgroundWorktreeSetup ? (
          <BackgroundWorktreeSetupChip snapshot={backgroundWorktreeSetup} />
        ) : null}
      </div>
    </div>
  );
}

function BackgroundWorktreeSetupChip({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  const ctx = use(TimelineRowCtx);
  const terminalId = snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = openTerminal && terminalId ? () => openTerminal(terminalId) : null;
  const scriptName = snapshot.setupScript?.name ?? "设置脚本";
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="muted"
            size="xs"
            className="ml-auto min-w-0 shrink-0"
            aria-label={`后台设置仍在运行：${scriptName}。显示设置进度。`}
          />
        }
      >
        <Spinner className="size-3 shrink-0" />
        <span className="truncate">后台设置</span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="lg" padding="compact">
        <WorktreeSetupCard
          snapshot={snapshot}
          embedded
          onCancel={null}
          onWorkLocally={null}
          onOpenTerminal={onOpenTerminal}
        />
      </PopoverPopup>
    </Popover>
  );
}

function CompactingLabel({ createdAt }: { createdAt: string | null }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Minimize2Icon aria-hidden="true" className="size-3" />
      {createdAt ? (
        <span>
          压缩中，已用时 <WorkingTimer createdAt={createdAt} />
        </span>
      ) : (
        "正在压缩…"
      )}
    </span>
  );
}

/** Empty until the turn has been quiet for a minute; the activity label beside it stays. */
function AgentSilenceNote({ since, heardFromAgent }: { since: string; heardFromAgent: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="status"
            ref={tickTextContent(
              (nowMs) => formatAgentOutputSilence(since, nowMs, heardFromAgent) ?? "",
              true,
            )}
            className="min-w-0 text-sm leading-relaxed text-warning before:me-1.5 before:text-muted-foreground before:content-['·'] empty:hidden max-sm:order-last max-sm:basis-full max-sm:ps-8 max-sm:before:hidden"
          />
        }
      />
      <TooltipPopup side="top">
        {heardFromAgent
          ? "这一轮已经一段时间没有新输出，会话仍在运行。等太久可以按输入框右下角的停止。"
          : "这一轮还没有收到模型的任何响应，会话仍在运行。等太久可以按输入框右下角的停止。"}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ThinkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thinking" }> }) {
  const ctx = use(TimelineRowCtx);
  const {
    isCompacting,
    isPreparingWorktree,
    liveAnswerPreview,
    providerStartingLabel,
    turnStartedAt,
  } = use(TimelineRowActivityCtx);
  if (isPreparingWorktree || isCompacting) return <WorkLogRow label="" />;
  // A failed group keeps this disclosure while an approval waits, but nothing is thinking then.
  const live = ctx.pendingApprovals.size === 0;
  const { heardFromAgent } = row;
  const { label, waiting, animated } = thinkingRowPresentation({
    heardFromAgent,
    live,
    providerStartingLabel,
    liveAnswerPreview,
  });
  const silenceSince = live && liveAnswerPreview == null ? row.silenceSince : null;
  const { groupId } = row;
  const line = (
    <span
      className={cn(
        "flex min-h-6 min-w-0 flex-1 items-center gap-x-1.5 px-0.5 text-sm leading-relaxed",
        // Only the orange note drops to its own line, and only on a narrow screen.
        silenceSince !== null && "max-sm:flex-wrap",
      )}
    >
      <span className="flex size-6 shrink-0 items-center justify-center">
        <LiveDotsGlyph waiting={waiting} animated={animated} />
      </span>
      <span
        className={cn(
          "min-w-0 truncate",
          waiting ? "text-muted-foreground" : "text-secondary-label",
        )}
      >
        {label}
      </span>
      <LiveStatusTail
        startIso={turnStartedAt ?? row.createdAt}
        expanded={row.expanded === true}
        expandable={groupId !== undefined}
      >
        {silenceSince !== null ? (
          <AgentSilenceNote since={silenceSince} heardFromAgent={heardFromAgent} />
        ) : null}
      </LiveStatusTail>
    </span>
  );
  if (groupId === undefined) {
    return <div className="flex min-h-6 w-full max-w-full items-center">{line}</div>;
  }
  return (
    <button
      type="button"
      className="group/live-work flex min-h-6 w-full max-w-full cursor-pointer items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      aria-expanded={row.expanded === true}
      onClick={() => ctx.onToggleWorkGroup(groupId, row.id, row.runId)}
    >
      {line}
    </button>
  );
}

function LiveActivityRow({
  label,
  iconName,
  toolIcon,
  failed = false,
  active = false,
  shimmer = false,
}: {
  label: ReactNode;
  iconName?: WorkEntryIconName;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  active?: boolean;
  shimmer?: boolean;
}) {
  const animated = active && !failed;
  const showShimmer = animated && shimmer;
  return (
    <div
      ref={animated ? observeVisibleAnimation : undefined}
      className="relative min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-sm leading-relaxed"
    >
      <LiveActivityContent
        label={label}
        iconName={iconName}
        toolIcon={toolIcon}
        failed={failed}
        announceFailure={failed}
        active={animated && !shimmer}
      />
      {showShimmer ? (
        <ActivityShimmerOverlay>
          <LiveActivityContent label={label} iconName={iconName} toolIcon={toolIcon} highlighted />
        </ActivityShimmerOverlay>
      ) : null}
    </div>
  );
}

function LiveActivityContent({
  label,
  iconName,
  toolIcon,
  failed = false,
  announceFailure = false,
  active = false,
  highlighted = false,
}: {
  label: ReactNode;
  iconName: WorkEntryIconName | undefined;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  announceFailure?: boolean;
  active?: boolean;
  highlighted?: boolean;
}) {
  const showTrailingFailureMark =
    failed && iconName !== undefined && !toolIconAcceptsTint(toolIcon);

  return (
    <WorkLogRow
      icon={
        iconName ? (
          <span
            className={cn(
              "flex size-4 items-center justify-center",
              failed
                ? failedToolIconClassName
                : highlighted
                  ? "text-foreground"
                  : "text-icon-muted",
            )}
            role={announceFailure ? "img" : undefined}
            aria-label={announceFailure ? "工具调用失败" : undefined}
          >
            <ToolActivityIconView
              icon={toolIcon}
              fallbackName={iconName}
              className="block size-4 shrink-0 stroke-2"
              muted={!highlighted}
            />
          </span>
        ) : null
      }
      label={
        <span
          className={cn(
            "block truncate",
            highlighted && "text-foreground",
            active && "live-tool-shine",
          )}
        >
          {label}
        </span>
      }
      trailing={
        showTrailingFailureMark ? (
          <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
        ) : null
      }
    />
  );
}

export function LiveWorkEntryTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-live" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const { turnStartedAt } = use(TimelineRowActivityCtx);
  const threadTarget = useThreadReadTarget(row.entry, ctx.activeThreadEnvironmentId);
  // Tense follows the step's own state: running reads 正在运行, finished reads 运行了.
  const label = describeWorkStep(row.entry, {
    active: false,
    fallbackLabel: liveWorkEntryLabel(row.entry, ctx.workspaceRoot, row.active),
  });
  const threadLabel = threadReadLabel(label, threadTarget);

  const item = row.entry.projectedItem?.item;
  const pendingApproval =
    item?.type === "approval_request" ? ctx.pendingApprovals.get(item.requestId) : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;

  const failed = workEntryDisplayIndicatesToolFailure(row.entry);

  return (
    <>
      <button
        type="button"
        className="group/live-work flex min-h-6 w-full max-w-full cursor-pointer items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        aria-label={failed ? `${threadLabel?.text ?? label}，工具调用失败` : undefined}
        aria-expanded={row.expanded}
        onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id, row.runId)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <LiveActivityRow
            label={
              row.entry.itemType === "reasoning" ? (
                <ChatMarkdown
                  inline
                  text={(row.entry.detail ?? label).slice(0, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)}
                  cwd={ctx.markdownCwd}
                  parseRawHtml={false}
                  extraRemarkPlugins={
                    row.active ? THINKING_PREVIEW_PLUGINS : THOUGHT_PREVIEW_PLUGINS
                  }
                />
              ) : threadLabel ? (
                <ThreadReadLabel
                  label={threadLabel}
                  environmentId={ctx.activeThreadEnvironmentId}
                  linked={false}
                />
              ) : (
                label
              )
            }
            iconName={workEntryIconName(row.entry)}
            toolIcon={row.entry.toolIcon ?? row.entry.toolSource?.icon}
            failed={failed}
            active={row.active}
          />
          {/* A finished-but-not-live step leaves the time used to the thinking row below it. */}
          <LiveStatusTail
            startIso={row.active ? (turnStartedAt ?? row.createdAt) : null}
            expanded={row.expanded}
            expandable
          />
        </span>
      </button>
      {row.expanded ? null : <CollapsedFailedSteps steps={row.failedSteps} groupId={row.groupId} />}
    </>
  );
}

/** Failed steps keep a line of their own while their group is collapsed. */
function CollapsedFailedSteps({
  steps,
  groupId,
}: {
  steps: ReadonlyArray<TimelineWorkEntry>;
  groupId: string;
}) {
  const { workspaceRoot, onToggleWorkEntry, onWorkEntryContentReady } = use(TimelineRowCtx);
  if (steps.length === 0) return null;
  return (
    <WorkLogList>
      <section aria-label="失败的步骤" data-failed-steps className="flex flex-col gap-rhythm-seam">
        {steps.map((step) => (
          <SimpleWorkEntryRow
            key={step.id}
            workEntry={step}
            workspaceRoot={workspaceRoot}
            wrapLabel
            onToggleEntry={(collapsed) => onToggleWorkEntry(groupId, collapsed, step.id)}
            onContentReady={() => onWorkEntryContentReady?.(groupId, step.id)}
          />
        ))}
      </section>
    </WorkLogList>
  );
}

export function WorkGroupToggleTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-toggle" }>;
}) {
  const ctx = use(TimelineRowCtx);
  return (
    <>
      <WorkGroupHeader
        label={row.summary}
        iconName={row.toolSurface ?? toolGroupSummaryIconName(row.summaryKind)}
        toolIcon={row.toolIcon}
        failed={row.hasFailure}
        expanded={row.expanded}
        createdAt={row.createdAt}
        timestampFormat={ctx.timestampFormat}
        onToggle={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
      />
      {row.expanded ? null : <CollapsedFailedSteps steps={row.failedSteps} groupId={row.groupId} />}
    </>
  );
}

function WorkGroupHeader(props: {
  label: string;
  iconName: WorkEntryIconName;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean | undefined;
  expanded: boolean;
  createdAt: string;
  timestampFormat: TimestampFormat;
  onToggle: () => void;
}) {
  return (
    <WorkLogButton
      aria-label={props.failed ? `${props.label}，工具调用失败` : props.label}
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      icon={
        <ToolActivityIconView
          icon={props.toolIcon}
          fallbackName={props.iconName}
          className="size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={
        <span className="inline-flex max-w-full min-w-0 items-center gap-1">
          <span className="truncate">{props.label}</span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-icon-muted opacity-75 transition-transform duration-150",
              props.expanded && "rotate-90",
            )}
          />
        </span>
      }
      trailing={
        <TimelineRowTimestamp createdAt={props.createdAt} timestampFormat={props.timestampFormat} />
      }
    />
  );
}
