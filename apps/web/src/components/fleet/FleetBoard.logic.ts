import { FLEET_AWAITING_MACHINE_ID } from "@t3tools/contracts";
import type { FleetSummaryRow, FleetTaskControlRefusal } from "@t3tools/contracts";
export const FLEET_BOARD_STATUSES = ["needsYou", "stuck", "working", "stopped", "done"] as const;
export type FleetBoardStatus = (typeof FLEET_BOARD_STATUSES)[number];

export type FleetBoardFilter = {
  readonly status?: FleetBoardStatus | undefined;
  readonly machine?: string | undefined;
  readonly repo?: string | undefined;
  readonly search?: string | undefined;
};

/**
 * The machine name a row's environmentId reads as: the name the summary source
 * gives it when it reports one (peer link label), else this client's own name
 * for the machine, else a placeholder. The waiting row of a subtask nobody
 * could take is keyed by a sentinel, not by a machine, and reads as its state.
 */
export function fleetMachineName(
  id: string,
  linked: ReadonlyMap<string, string>,
  directory: ReadonlyMap<string, string>,
): string {
  if (id === FLEET_AWAITING_MACHINE_ID) return "等空位";
  return linked.get(id) || directory.get(id) || "未命名电脑";
}

/** The waiting row of a subtask nobody could take: keyed by the sentinel, not by a machine. */
export const isFleetAwaitingRow = (row: Pick<FleetSummaryRow, "environmentId">): boolean =>
  row.environmentId === FLEET_AWAITING_MACHINE_ID;

/** Whether the row's machine is connected here. The waiting row has no machine to connect. */
export const fleetMachineConnected = (
  row: Pick<FleetSummaryRow, "environmentId">,
  connectedIds: ReadonlySet<string>,
): boolean => isFleetAwaitingRow(row) || connectedIds.has(row.environmentId);

/** The machines the rows come from, for the machine filter: the waiting row is not one. */
export const fleetMachineIds = (
  rows: readonly Pick<FleetSummaryRow, "environmentId">[],
): string[] => [
  ...new Set(rows.filter((row) => !isFleetAwaitingRow(row)).map((row) => row.environmentId)),
];

/** The row's attempt; the waiting row is sent without one, which means attempt 0. */
export const fleetRowAttempt = (row: Pick<FleetSummaryRow, "environmentId" | "attempt">) =>
  row.attempt ?? (isFleetAwaitingRow(row) ? 0 : undefined);

/** Appends a short environment id suffix when two machines share the same display name. */
export function disambiguateMachineNames(
  ids: readonly string[],
  baseName: (id: string) => string,
): ReadonlyMap<string, string> {
  const names = ids.map((id) => [id, baseName(id)] as const);
  const counts = new Map<string, number>();
  for (const [, name] of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const [id, name] of names) {
    result.set(id, (counts.get(name) ?? 0) > 1 && id ? `${name} (${id.slice(0, 6)})` : name);
  }
  return result;
}

/** The machine to aggregate from: the requested/primary one if in candidates, else the first candidate. */
export function defaultFleetSource<Id extends string>(
  preferred: Id | null,
  candidates: readonly Id[],
): Id | null {
  if (preferred !== null && candidates.includes(preferred)) return preferred;
  return candidates[0] ?? null;
}

export function fleetReason(reason: string): string {
  switch (reason) {
    case "waiting:command":
      return "等你批准命令";
    case "waiting:file-change":
      return "等你批准改文件";
    case "waiting:user_input":
      return "在等你回答";
    case "waiting:auth_refresh":
      return "要重新登录";
    default:
      return reason.startsWith("waiting:")
        ? "等待处理"
        : (reason.split(/\r?\n/, 1)[0]?.slice(0, 80) ?? "");
  }
}

export function fleetFullReason(reason: string): string {
  return reason.startsWith("waiting:") ? fleetReason(reason) : reason;
}

export function fleetStaleReason(
  row: Pick<FleetSummaryRow, "stale" | "staleReason">,
): string | null {
  if (!row.stale || row.staleReason === "environment offline") return null;
  if (row.staleReason === "lease lost") return "出错了 · 这台电脑已不在处理这单";
  if (row.staleReason === "awaiting machine") return "出错了 · 等空位，没有能接手的电脑";
  if (row.staleReason === "redispatch cap reached") return "重试到头 · 不再自动重派";
  return "出错了 · 信息可能过时";
}

/** The status age line; only needs-you rows carry the 状态截至 wording (they may be acted on late). */
export function fleetStatusAge(updatedAt: string, now: number, needsYou: boolean): string {
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  return needsYou ? `状态截至 ${minutes} 分钟前` : `${minutes} 分钟前`;
}

export function isFleetOfflineRow(row: Pick<FleetSummaryRow, "stale" | "staleReason">): boolean {
  return row.stale && row.staleReason === "environment offline";
}

export type FleetStatusCounts = Record<FleetBoardStatus, number> & { offline: number };

export function fleetStatusCounts(rows: readonly FleetSummaryRow[]): FleetStatusCounts {
  const counts: FleetStatusCounts = {
    needsYou: 0,
    stuck: 0,
    working: 0,
    stopped: 0,
    done: 0,
    offline: 0,
  };
  for (const row of rows) {
    counts[fleetBoardStatusOf(row)]++;
    if (isFleetOfflineRow(row)) counts.offline++;
  }
  return counts;
}

const BOARD_STATUS_OF_BADGE = {
  等你处理: "needsYou",
  出错了: "stuck",
  运行中: "working",
  已停止: "stopped",
  已完成: "done",
} as const satisfies Record<ReturnType<typeof fleetTaskStateText>["badge"], FleetBoardStatus>;

/** The one status a row counts under: its badge. Filter chips, group headers and the active/done split all read it. */
export const fleetBoardStatusOf = (row: FleetSummaryRow): FleetBoardStatus =>
  BOARD_STATUS_OF_BADGE[fleetTaskStateText(row).badge];

const matchesStatus = (row: FleetSummaryRow, status: FleetBoardStatus): boolean =>
  fleetBoardStatusOf(row) === status;

export function filterFleetRows(
  rows: readonly FleetSummaryRow[],
  filter: FleetBoardFilter,
): FleetSummaryRow[] {
  const raw = filter.search?.trim().toLocaleLowerCase() ?? "";
  // A leading # turns the query into an issue-number lookup; the title is not searched.
  const issueQuery = raw.startsWith("#") ? raw.slice(1) : undefined;
  const query = issueQuery === undefined ? raw : "";
  return rows.filter(
    (row) =>
      (filter.status === undefined || matchesStatus(row, filter.status)) &&
      (filter.machine === undefined || row.environmentId === filter.machine) &&
      (filter.repo === undefined || row.repo === filter.repo) &&
      (issueQuery !== undefined
        ? issueQuery === "" || String(row.issue ?? "") === issueQuery
        : query === "" ||
          row.title.toLocaleLowerCase().includes(query) ||
          (/^\d+$/.test(query) && String(row.issue ?? "") === query)),
  );
}

export function groupFleetRows(rows: readonly FleetSummaryRow[], name: (id: string) => string) {
  const groups = new Map<string, FleetSummaryRow[]>();
  for (const row of rows) {
    const group = groups.get(row.environmentId);
    if (group) group.push(row);
    else groups.set(row.environmentId, [row]);
  }
  const rank = (row: FleetSummaryRow) => FLEET_BOARD_STATUSES.indexOf(fleetBoardStatusOf(row));
  return [...groups]
    .map(([environmentId, entries]) => {
      entries.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
      return {
        environmentId,
        name: name(environmentId),
        rows: entries,
        counts: fleetStatusCounts(entries),
      };
    })
    .sort(
      (a, b) =>
        Number(b.counts.needsYou > 0) - Number(a.counts.needsYou > 0) ||
        Number(b.counts.offline > 0) - Number(a.counts.offline > 0) ||
        a.name.localeCompare(b.name),
    );
}

type FleetTaskControlSignal =
  | { readonly outcome: "done" | "already" }
  | { readonly outcome: "refused"; readonly reason: FleetTaskControlRefusal };

export type FleetTaskSignals = {
  readonly machineName?: string;
  readonly coordinatorConnected?: boolean;
  readonly canOperate?: boolean;
  readonly machineConnected?: boolean;
  readonly stopping?: boolean;
  readonly redispatching?: boolean;
  readonly controlResult?: FleetTaskControlSignal;
};
export type FleetTaskAction = {
  readonly kind: "stop" | "redispatch" | "open-session" | "handle";
  readonly label: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly replacement?: "去连接";
  readonly threadId?: string;
};

const isSubtask = (row: FleetSummaryRow) => row.parentTaskId !== undefined;
const threadFor = (row: FleetSummaryRow) =>
  row.threadId ??
  (row.parentTaskId !== undefined &&
  row.reason === "awaiting pickup" &&
  row.repo !== undefined &&
  row.issue !== undefined &&
  row.taskId !== undefined &&
  row.attempt !== undefined
    ? `fleet:${row.repo}:${row.issue}:${row.taskId}:a${row.attempt}`
    : undefined);

export function fleetTaskStateText(
  row: FleetSummaryRow,
  signals: FleetTaskSignals = {},
): {
  readonly badge: "运行中" | "等你处理" | "出错了" | "已完成" | "已停止";
  readonly reason: string | null;
} {
  const computer = signals.machineName ?? "未命名电脑";
  if (
    signals.controlResult?.outcome === "refused" &&
    signals.controlResult.reason === "parent-ended"
  )
    return { badge: "出错了", reason: "父活已结束" };
  if (signals.stopping) return { badge: "运行中", reason: "正在停止" };
  if (row.taskStatus === "cancelled") return { badge: "已停止", reason: null };
  if (row.taskStatus === "completed") return { badge: "已完成", reason: null };
  if (row.staleReason === "awaiting machine")
    return { badge: "出错了", reason: "等空位，没有能接手的电脑" };
  if (row.taskStatus === "failed" || row.taskStatus === "interrupted") {
    const reason =
      row.staleReason === "diverged"
        ? "分支和远端分叉"
        : row.staleReason === "unreadable"
          ? "读不到远端"
          : row.attempt === undefined
            ? null
            : `失败了（第 ${row.attempt} 次）`;
    return { badge: "出错了", reason };
  }
  if (row.staleReason === "missed pickup" && row.reason === "awaiting pickup")
    return { badge: "出错了", reason: `${computer} 没接手` };
  if (row.staleReason === "lease lost")
    return { badge: "出错了", reason: `${computer} 已不在处理这一步` };
  if (row.reason === "awaiting pickup")
    return { badge: "运行中", reason: `已交给 ${computer}，等它接手` };
  if (row.needsYou) return { badge: "等你处理", reason: fleetReason(row.reason) || null };
  if (row.phase === "done") return { badge: "已完成", reason: null };
  if (row.phase === "stuck") return { badge: "出错了", reason: fleetReason(row.reason) || null };
  return { badge: "运行中", reason: null };
}

export function fleetTaskActions(
  row: FleetSummaryRow,
  signals: FleetTaskSignals = {},
): {
  readonly board: readonly FleetTaskAction[];
  readonly detail: readonly FleetTaskAction[];
} {
  const text = fleetTaskStateText(row, signals);
  const subtask = isSubtask(row);
  const thread = threadFor(row);
  const open =
    thread === undefined
      ? null
      : {
          kind: "open-session" as const,
          label: "打开会话",
          enabled: signals.machineConnected !== false,
          ...(signals.machineConnected === false ? { disabledReason: "没连上这台电脑" } : {}),
          threadId: thread,
        };
  const gate = (action: FleetTaskAction): FleetTaskAction => {
    if (signals.stopping)
      return { ...action, label: "正在停止", enabled: false, disabledReason: "正在停止" };
    if (signals.redispatching)
      return { ...action, label: "正在重派", enabled: false, disabledReason: "正在重派" };
    if (signals.coordinatorConnected !== true)
      return { ...action, enabled: false, disabledReason: "没连上协调者", replacement: "去连接" };
    if (signals.canOperate !== true)
      return { ...action, enabled: false, disabledReason: "没有操作权限", replacement: "去连接" };
    const refusal =
      signals.controlResult?.outcome === "refused" ? signals.controlResult.reason : undefined;
    if (refusal === "not-coordinator")
      return { ...action, enabled: false, disabledReason: "协调者换了，交回后再操作" };
    return action;
  };
  if (text.reason === "父活已结束" || text.badge === "已完成")
    return { board: [], detail: open && text.badge === "已完成" ? [open] : [] };
  if (signals.stopping)
    return {
      board: [],
      detail: subtask ? [gate({ kind: "stop", label: "停止", enabled: true })] : [],
    };
  const control = !subtask
    ? null
    : text.badge === "已停止" || text.badge === "出错了"
      ? gate({ kind: "redispatch", label: "重派", enabled: true })
      : gate({ kind: "stop", label: "停止", enabled: true });
  const handle =
    text.badge === "等你处理" && open?.enabled === true
      ? { ...open, kind: "handle" as const, label: "去处理" }
      : null;
  const showOpen = text.reason !== "等空位，没有能接手的电脑" && !text.reason?.endsWith("没接手");
  return {
    board: handle ? [handle] : control?.kind === "redispatch" ? [control] : [],
    detail: [
      ...(control?.kind === "redispatch" ? [control] : []),
      ...(showOpen && open ? [open] : []),
      ...(control?.kind === "stop" ? [control] : []),
    ],
  };
}

export const fleetTaskAttemptText = (row: FleetSummaryRow) =>
  isSubtask(row) && fleetRowAttempt(row) !== undefined ? `第 ${fleetRowAttempt(row)} 次` : null;
export const fleetTaskLocationText = (row: FleetSummaryRow, machineName: string) =>
  row.staleReason === "awaiting machine" ? null : `在 ${machineName}`;

/** What one click on a row left behind, until the board catches up or the entry goes stale. */
export type FleetTaskControlEntry =
  | { readonly phase: "pending"; readonly kind: "stop" | "redispatch"; readonly attempt: number }
  | { readonly phase: "stopped"; readonly attempt: number; readonly at: number }
  | {
      readonly phase: "refused";
      readonly attempt: number;
      readonly at: number;
      readonly result: Extract<FleetTaskControlSignal, { outcome: "refused" }>;
    }
  | {
      readonly phase: "failed";
      readonly attempt: number;
      readonly at: number;
      readonly message: string;
    };

/** How long an answered click keeps shaping the row; the board clock ticks by the minute, so the real wait can run a minute longer. */
export const FLEET_CONTROL_ENTRY_MS = 120_000;

const entryLive = (
  entry: Extract<FleetTaskControlEntry, { at: number }>,
  row: FleetSummaryRow,
  now: number,
) => entry.attempt === fleetRowAttempt(row) && now - entry.at < FLEET_CONTROL_ENTRY_MS;

export function fleetTaskControlSignals(
  row: FleetSummaryRow,
  entry: FleetTaskControlEntry | undefined,
  now: number,
): Pick<FleetTaskSignals, "stopping" | "redispatching" | "controlResult"> {
  if (entry === undefined) return {};
  if (entry.phase === "pending")
    return entry.kind === "stop" ? { stopping: true } : { redispatching: true };
  if (!entryLive(entry, row, now)) return {};
  if (entry.phase === "stopped") return row.taskStatus === "cancelled" ? {} : { stopping: true };
  if (entry.phase === "refused") return { controlResult: entry.result };
  return {};
}

const REFUSAL_NOTE: Partial<Record<FleetTaskControlRefusal, string>> = {
  "still-running": "还在运行，等它停下后再重派",
  completed: "已完成，不能再操作",
  "no-machine": "没有能接手的电脑，等空位",
  "not-subtask": "这一行不是子任务",
};

/** The sentence a failed or refused click leaves on the row; the signals already carry parent-ended and not-coordinator. */
export function fleetTaskControlNote(
  row: FleetSummaryRow,
  entry: FleetTaskControlEntry | undefined,
  now: number,
): string | null {
  if (entry === undefined || entry.phase === "pending" || entry.phase === "stopped") return null;
  if (!entryLive(entry, row, now)) return null;
  return entry.phase === "failed" ? entry.message : (REFUSAL_NOTE[entry.result.reason] ?? null);
}

export function fleetTaskControlEntry(
  kind: "stop" | "redispatch",
  attempt: number,
  now: number,
  outcome: FleetTaskControlSignal | { readonly failure: string } | null,
): FleetTaskControlEntry | undefined {
  if (outcome === null) return undefined;
  if ("failure" in outcome)
    return {
      phase: "failed",
      attempt,
      at: now,
      message: `${kind === "stop" ? "无法停止" : "无法重派"}：${outcome.failure}`,
    };
  if (outcome.outcome === "refused") return { phase: "refused", attempt, at: now, result: outcome };
  return kind === "stop" ? { phase: "stopped", attempt, at: now } : undefined;
}
