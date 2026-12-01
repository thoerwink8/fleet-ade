import { fleetSummaryRowKey } from "@t3tools/client-runtime/state/fleet-summary";
import type { FleetSummaryRow } from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import {
  type FleetTaskControlEntry,
  type FleetTaskSignals,
  fleetReason,
  fleetStaleReason,
  fleetStatusAge,
  fleetTaskActions,
  fleetTaskControlNote,
  fleetTaskControlSignals,
  fleetTaskStateText,
  isFleetOfflineRow,
} from "./FleetBoard.logic";
import { FleetTaskActionButton } from "./FleetTaskActionButton";
import type { FleetTaskControlKind } from "./useFleetTaskControl";

const BADGE_VARIANT = {
  运行中: "dot-active",
  等你处理: "dot-attention",
  出错了: "dot-blocked",
  已完成: "dot-done",
  已停止: "secondary",
} as const;

export const FleetBoardRow = memo(function FleetBoardRow({
  row,
  machineName,
  machineConnected,
  now,
  selected,
  onSelect,
  controls,
  entry,
  onControl,
}: {
  row: FleetSummaryRow;
  machineName: string;
  machineConnected: boolean;
  /** Shared minute-granular epoch ms, so a page of rows never re-renders alone. */
  now: number;
  selected: boolean;
  onSelect: (key: string) => void;
  /** What the coordinator connection allows, shared by every row. */
  controls: Pick<FleetTaskSignals, "coordinatorConnected" | "canOperate">;
  entry: FleetTaskControlEntry | undefined;
  onControl: (kind: FleetTaskControlKind, row: FleetSummaryRow) => void;
}) {
  const key = fleetSummaryRowKey(row);
  const staleText = fleetStaleReason(row);
  const offline = isFleetOfflineRow(row);
  const age = fleetStatusAge(row.updatedAt, now, row.needsYou);
  const signals: FleetTaskSignals = {
    machineName,
    machineConnected,
    ...controls,
    ...fleetTaskControlSignals(row, entry, now),
  };
  const state = fleetTaskStateText(row, signals);
  const isSubtask = row.parentTaskId !== undefined;
  const reasonText = isSubtask
    ? (state.reason ?? (state.badge === "出错了" ? staleText : null) ?? "")
    : staleText !== null
      ? staleText
      : row.needsYou || row.phase === "stuck"
        ? fleetReason(row.reason)
        : "";
  const bodyLine = reasonText || row.lastProgress;
  const note = fleetTaskControlNote(row, entry, now);
  const actions = fleetTaskActions(row, signals).board;
  const repoIssue =
    row.repo !== undefined && row.issue !== undefined
      ? `${row.repo} #${row.issue}`
      : row.repo !== undefined
        ? row.repo
        : row.issue !== undefined
          ? `#${row.issue}`
          : "";
  const metaTail = [machineName, repoIssue].filter(Boolean).join(" · ");

  return (
    <div
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded-md transition-colors [content-visibility:auto] [contain-intrinsic-block-size:auto_76px]",
        selected ? "bg-accent" : "hover:bg-accent/60",
      )}
    >
      <button
        type="button"
        data-fleet-row={key}
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(key)}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-md px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex min-w-0 items-center gap-2">
          {offline ? <Badge variant="secondary">最后已知</Badge> : null}
          <Badge variant={BADGE_VARIANT[state.badge]}>{state.badge}</Badge>
          <span className="min-w-0 flex-1 truncate text-title font-medium">{row.title}</span>
          {age ? (
            <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums sm:inline">
              {age}
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{bodyLine || "暂无进展"}</span>
          {age ? <span className="shrink-0 tabular-nums sm:hidden">{age}</span> : null}
        </div>
        {metaTail ? (
          <div className="min-w-0 truncate text-xs text-muted-foreground/80">{metaTail}</div>
        ) : null}
        {note !== null ? (
          <div role="status" className="min-w-0 text-xs text-warning">
            {note}
          </div>
        ) : null}
      </button>
      {actions.map((action) => (
        <div key={action.kind} className="shrink-0">
          <FleetTaskActionButton action={action} row={row} size="xs" onControl={onControl} />
        </div>
      ))}
      <ChevronRightIcon aria-hidden className="me-2 size-3.5 shrink-0 text-muted-foreground/60" />
    </div>
  );
});
