import type { DataFreshness } from "@t3tools/contracts";

import { Spinner } from "./ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { formatRelativeTimeLabel } from "../timestampFormat";

/**
 * Says how old the numbers on a page are when the server answered from a cache that is reading
 * again, and why a refresh did not change them. The server's reason is for the tooltip; the
 * visible sentence is fixed.
 */
export function DataFreshnessNote({
  freshness,
  nowMs,
}: {
  readonly freshness: DataFreshness | null | undefined;
  readonly nowMs?: number;
}) {
  if (freshness === null || freshness === undefined) return null;
  const age = formatRelativeTimeLabel(new Date(freshness.updatedAt).toISOString(), nowMs);
  return (
    <p
      className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
      data-testid="data-freshness"
    >
      <span>{age === "" ? "更新时间未知" : `更新于 ${age}`}</span>
      {freshness.refreshing ? (
        <span className="flex items-center gap-1">
          <Spinner aria-hidden size="sm" />
          正在刷新
        </span>
      ) : null}
      {freshness.refreshError === undefined ? null : (
        <Tooltip>
          <TooltipTrigger render={<span className="underline decoration-dotted" />}>
            刷新失败，显示的是上次的数据
          </TooltipTrigger>
          <TooltipPopup side="top">{freshness.refreshError}</TooltipPopup>
        </Tooltip>
      )}
    </p>
  );
}
