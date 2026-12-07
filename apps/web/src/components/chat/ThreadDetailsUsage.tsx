import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  ThreadUsage,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  type LimitPace,
  limitsNotice,
  paceOf,
  remainingPercent,
  staleLimitsNotice,
  usageWindowSnapshotStale,
} from "@t3tools/shared/usageLimits";
import type { ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  buildContextBar,
  buildContextDetailRows,
  type ContextBarModel,
  type ContextSegmentKey,
} from "./threadDetailsContext.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadDetailsZone, ThreadDetailsZoneNote } from "./ThreadDetailsZone";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: "用量消耗偏快",
  on: "用量消耗适中",
  under: "用量消耗偏慢",
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly promptCacheExpiresAt?: string | null;
  readonly threadUsage?: ThreadUsage | null;
}

type UsageTone = "error" | "warning" | null;

/** The selected provider's limit windows. Each row reads as room left. */
export function ThreadDetailsUsage({
  providerInstanceId,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow">) {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const report =
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
      : null;
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const account = report?.accounts.find((entry) => entry.instanceId === providerInstanceId);
  const limits =
    account?.limits ??
    providers.find((provider) => provider.instanceId === providerInstanceId)?.usageLimits;
  if (!limits) return null;
  const notice = staleLimitsNotice(limits, now, account?.stale) ?? limitsNotice(limits);

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title="用量限制"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {notice ? (
          <UsageRow
            label="限制"
            fill={null}
            tone={null}
            value="不可用"
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : (
          limits.windows
            .filter((window) => !usageWindowSnapshotStale(window, limits.checkedAt, now))
            .map((window) => <LimitRow key={window.id} window={window} now={now} />)
        )}
      </div>
    </ThreadDetailsSection>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({
  usage,
  promptCacheExpiresAt = null,
  threadUsage = null,
}: {
  readonly usage: ContextWindowSnapshot | null;
  readonly promptCacheExpiresAt?: string | null;
  readonly threadUsage?: ThreadUsage | null;
}) {
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const maxTokens =
    usage !== null && usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    usage !== null && maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage?.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = usage !== null ? formatContextWindowTokens(usage.usedTokens) : null;
  const bar =
    usage !== null
      ? buildContextBar({
          maxTokens,
          usedTokens: usage.usedTokens,
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
          autoCompactThreshold: threshold,
        })
      : null;
  const detailRows = buildContextDetailRows(
    {
      inputTokens: usage?.inputTokens,
      cachedInputTokens: usage?.cachedInputTokens,
      outputTokens: usage?.outputTokens,
      reasoningOutputTokens: usage?.reasoningOutputTokens,
      promptCacheExpiresAt,
      threadUsage,
    },
    nowMs,
  );
  return (
    <ThreadDetailsZone id="context" title="上下文">
      {usage === null && detailRows.length === 0 ? (
        <ThreadDetailsZoneNote>还没有用量数据</ThreadDetailsZoneNote>
      ) : null}
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs empty:hidden">
        {usage !== null && usedTokens !== null ? (
          <UsageRow
            label="上下文"
            fill={bar !== null ? null : used}
            tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
            tick={bar !== null ? null : tick}
            muted
            value={
              maxTokens !== null
                ? bar === null && threshold !== null && threshold > 0
                  ? `${usedTokens} / 阈值 ${formatContextWindowTokens(threshold)}`
                  : `${usedTokens} / ${formatContextWindowTokens(maxTokens)}`
                : usedTokens
            }
            ariaValue={used !== null ? `已用 ${used}%` : `已用 ${usedTokens} 词元`}
            tooltip={
              <>
                <span className="text-foreground">
                  {used !== null ? `上下文：已用 ${used}%` : `上下文：已用 ${usedTokens} 词元`}
                </span>
                {maxTokens !== null ? (
                  <span className="text-muted-foreground">
                    共 {maxTokens.toLocaleString("en-US")} 词元，已用{" "}
                    {usage.usedTokens.toLocaleString("en-US")}
                  </span>
                ) : null}
                {threshold !== null && threshold > 0 ? (
                  <span className="text-muted-foreground">
                    {formatContextWindowCompactionMessage(threshold)}
                  </span>
                ) : null}
              </>
            }
          />
        ) : null}
        {bar !== null ? <ContextBar bar={bar} /> : null}
        {detailRows.map((row) => (
          <UsageRow
            key={row.key}
            label={row.label}
            fill={row.fill}
            tone={null}
            muted
            value={row.value}
            tooltip={row.tooltipLines.map((line, index) => (
              <span
                key={line}
                className={index === 0 ? "text-foreground" : "text-muted-foreground"}
              >
                {line}
              </span>
            ))}
          />
        ))}
      </div>
    </ThreadDetailsZone>
  );
}

const SEGMENT_TONE: Record<ContextSegmentKey, string> = {
  cache: "bg-muted-foreground/45",
  fresh: "bg-foreground/80",
  output: "bg-info",
  other: "bg-muted-foreground/25",
  remaining: "bg-transparent",
};

/** Four-part bar of the window with a legend; a tick marks where the provider compacts. */
function ContextBar({ bar }: { readonly bar: ContextBarModel }) {
  const drawn = bar.segments.filter((segment) => segment.key !== "remaining");
  const legend = bar.segments.filter((segment) => segment.key !== "other");
  const summary = bar.segments
    .map((segment) => `${segment.label} ${formatContextWindowTokens(segment.tokens)}`)
    .join("，");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            role="img"
            aria-label={`上下文分段：${summary}${
              bar.thresholdTokens !== null
                ? `，自动压缩 ${formatContextWindowTokens(bar.thresholdTokens)}`
                : ""
            }`}
            data-testid="context-bar"
            className="col-span-3 flex cursor-default flex-col gap-1 rounded-lg px-2.5 py-1 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="relative block h-2 rounded-full bg-muted-foreground/15">
          <span className="absolute inset-0 flex overflow-hidden rounded-full">
            {drawn.map((segment) =>
              segment.percent > 0 ? (
                <span
                  key={segment.key}
                  data-segment={segment.key}
                  // A reported part stays visible: 2px at least, and the larger parts shrink to make room.
                  className={cn("h-full min-w-[2px]", SEGMENT_TONE[segment.key])}
                  style={{ flex: `0 1 ${segment.percent}%` }}
                />
              ) : null,
            )}
          </span>
          {bar.tickPercent !== null ? (
            <span
              aria-hidden
              data-testid="context-bar-tick"
              className="absolute -inset-y-0.5 w-px -translate-x-1/2 bg-foreground/70"
              style={{ left: `${bar.tickPercent}%` }}
            />
          ) : null}
        </span>
        <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {legend.map((segment) => (
            <span key={segment.key} className="flex items-center gap-1 whitespace-nowrap">
              {segment.key === "remaining" ? null : (
                <span
                  aria-hidden
                  className={cn("size-2 rounded-full", SEGMENT_TONE[segment.key])}
                />
              )}
              <span>{segment.label}</span>
              <span className="font-medium tabular-nums text-foreground/80">
                {formatContextWindowTokens(segment.tokens)}
              </span>
            </span>
          ))}
          {bar.thresholdTokens !== null ? (
            <span className="flex items-center gap-1 whitespace-nowrap">
              <span aria-hidden className="h-3 w-px bg-foreground/70" />
              <span>自动压缩</span>
              <span className="font-medium tabular-nums text-foreground/80">
                {formatContextWindowTokens(bar.thresholdTokens)}
              </span>
            </span>
          ) : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {bar.segments.map((segment, index) => (
            <span
              key={segment.key}
              className={index === 0 ? "text-foreground" : "text-muted-foreground"}
            >
              {segment.label}：{segment.tokens.toLocaleString("en-US")} 词元
            </span>
          ))}
          <span className="text-muted-foreground">
            窗口共 {bar.windowTokens.toLocaleString("en-US")} 词元
          </span>
          {bar.thresholdTokens !== null ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(bar.thresholdTokens)}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function LimitRow({
  window,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      label={window.label}
      fill={left}
      tone={left <= 10 ? "error" : left <= 20 ? "warning" : null}
      value={`${left}%`}
      ariaValue={`剩余 ${left}%`}
      tooltip={
        <>
          <span className="text-foreground">
            {window.label}：剩余 {left}%
          </span>
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)} 重置
            </span>
          ) : null}
          {pace ? <span className="text-muted-foreground">{PACE_LABEL[pace]}</span> : null}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. */
function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  tooltip,
  muted = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={`${label}: ${ariaValue}`}
            className="col-span-3 grid min-h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 py-0.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground">{label}</span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/60"
                style={{ left: `${tick}%` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}
