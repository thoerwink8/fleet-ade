import { CHILD_SUMMARY_IDLE_MS, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import type {
  NodeId,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import {
  canStopSubagent,
  canStopSubagentWorkflow,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import * as DateTime from "effect/DateTime";

/**
 * Background-work section rows from subagents, provider commands, and child sessions.
 * Only formats existing fields; never fetches or guesses silence without a real output timestamp.
 */

/** Active (and visible failed) rows beyond this scroll inside the section instead of growing the column. */
export const BACKGROUND_WORK_SCROLL_AFTER = 6;
/** Finished rows kept for the session, newest first; older ones leave the section. */
export const BACKGROUND_WORK_COMPLETED_CAP = 20;
/** The second line names a silence only once it passes this. */
export const BACKGROUND_WORK_SILENCE_AFTER_MS = 5 * 60 * 1000;

const ACTIVE_STATUSES: Readonly<Record<string, true>> = {
  pending: true,
  running: true,
  waiting: true,
  needs_approval: true,
  needs_answer: true,
};

export type BackgroundWorkSource = "subagent" | "command" | "child";

export type BackgroundWorkStopTarget =
  | { readonly kind: "subagent"; readonly threadId: ThreadId; readonly subagentId: NodeId }
  | { readonly kind: "workflow"; readonly threadId: ThreadId; readonly subagentId: NodeId };

export interface BackgroundWorkRowInput {
  readonly id: string;
  readonly source: BackgroundWorkSource;
  readonly title: string;
  /** Display name of the agent behind the row (the session's own agent for command rows). */
  readonly agentName: string | null;
  readonly status: string;
  /** ISO strings, or null when the roster keeps none. */
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  /** The progress sentence, when the source keeps one. */
  readonly progress: string | null;
  /**
   * When the row last produced output, epoch milliseconds. `null` means the source keeps no such
   * timestamp, so the silence line is omitted rather than guessed.
   */
  readonly lastOutputAtMs: number | null;
  /** Raw server reason shown as the status word when no table word fits; never a guessed label. */
  readonly statusLabel: string | null;
  /** Set on a finished row whose outcome names a reason, so that reason can be marked. */
  readonly errorReason: string | null;
  /** Target for the Stop button, or null when the contract cannot stop this row individually. */
  readonly stop: BackgroundWorkStopTarget | null;
  /** The child session a row click opens when one exists. */
  readonly childThreadId: ThreadId | null;
  /** Repo name, set on child rows whose summary names one. Drives the per-repo filter. */
  readonly repo: string | null;
  /** Computer name, set only on rows running on another computer. */
  readonly machine: string | null;
  /** How many sessions this row's session delegated further down; 0 when none. */
  readonly grandchildCount: number;
}

export interface BackgroundWorkStatusWord {
  readonly label: string;
  /** The failure mark: the type icon and the word both read as the failure colour. */
  readonly failed: boolean;
}

const STATUS_WORDS: Readonly<Record<string, BackgroundWorkStatusWord>> = {
  pending: { label: "等空位", failed: false },
  running: { label: "运行中", failed: false },
  waiting: { label: "等空位", failed: false },
  needs_approval: { label: "等你批准", failed: false },
  needs_answer: { label: "等你回答", failed: false },
  completed: { label: "已完成", failed: false },
  failed: { label: "出错了", failed: true },
  cancelled: { label: "已停止", failed: false },
  interrupted: { label: "已停止", failed: false },
};

export function backgroundWorkStatusWord(status: string): BackgroundWorkStatusWord {
  // Unknown statuses show no word rather than an invented one.
  return STATUS_WORDS[status] ?? { label: "", failed: false };
}

/** The word a row displays: the server's own reason when present, else the status table. */
export function backgroundWorkRowStatusWord(
  row: Pick<BackgroundWorkRowInput, "status" | "statusLabel">,
): BackgroundWorkStatusWord {
  const word = backgroundWorkStatusWord(row.status);
  return row.statusLabel !== null ? { ...word, label: row.statusLabel } : word;
}

export function isActiveBackgroundWork(status: string): boolean {
  return ACTIVE_STATUSES[status] === true;
}

/** Statuses that need a person to act: approve, answer, or look at an error. */
const ATTENTION_STATUSES: Readonly<Record<string, true>> = {
  needs_approval: true,
  needs_answer: true,
  failed: true,
};

export function backgroundWorkNeedsAttention(status: string): boolean {
  return ATTENTION_STATUSES[status] === true;
}

export interface BackgroundWorkCounts {
  /** Rows whose status is 运行中. Queued (等空位), finished, and stopped rows are not counted. */
  readonly running: number;
  /** Rows waiting on a person (等你批准, 等你回答) or in 出错了. Finished and stopped rows never count. */
  readonly attention: number;
}

export function backgroundWorkCounts(
  rows: ReadonlyArray<Pick<BackgroundWorkRowInput, "status">>,
): BackgroundWorkCounts {
  let running = 0;
  let attention = 0;
  for (const row of rows) {
    if (row.status === "running") running += 1;
    else if (backgroundWorkNeedsAttention(row.status)) attention += 1;
  }
  return { running, attention };
}

/** The section heading of a commander session: "N 运行中 · M 等你处理". */
export function backgroundWorkHeading(counts: BackgroundWorkCounts): string {
  return `${counts.running} 运行中 · ${counts.attention} 等你处理`;
}

/** Repos present across the rows, sorted. The filter only appears when there are two or more. */
export function backgroundWorkRepoOptions(
  rows: ReadonlyArray<Pick<BackgroundWorkRowInput, "repo">>,
): ReadonlyArray<string> {
  const repos = new Set<string>();
  for (const row of rows) if (row.repo !== null) repos.add(row.repo);
  return repos.size >= 2 ? [...repos].toSorted((a, b) => a.localeCompare(b)) : [];
}

/** `null`, or a repo no longer among the options, keeps every row. */
export function filterBackgroundWorkByRepo<T extends Pick<BackgroundWorkRowInput, "repo">>(
  rows: ReadonlyArray<T>,
  repo: string | null,
  options: ReadonlyArray<string>,
): ReadonlyArray<T> {
  if (repo === null || !options.includes(repo)) return rows;
  return rows.filter((row) => row.repo === repo);
}

/** Minute-level running time: "不到 1 分钟", "N 分钟", "N 小时 M 分钟". No second ticks. */
export function backgroundWorkElapsedText(
  row: Pick<BackgroundWorkRowInput, "startedAt" | "completedAt" | "status">,
  nowMs: number,
): string | null {
  if (row.startedAt === null) return null;
  const start = Date.parse(row.startedAt);
  const end = isActiveBackgroundWork(row.status)
    ? nowMs
    : row.completedAt !== null
      ? Date.parse(row.completedAt)
      : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const minutes = Math.floor(Math.max(0, end - start) / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`;
}

/** Whole minutes since the last output, but only past the silence threshold; otherwise nothing. */
export function backgroundWorkSilenceMinutes(
  lastOutputAtMs: number | null,
  nowMs: number,
): number | null {
  if (lastOutputAtMs === null) return null;
  const elapsed = nowMs - lastOutputAtMs;
  if (!Number.isFinite(elapsed) || elapsed <= BACKGROUND_WORK_SILENCE_AFTER_MS) return null;
  return Math.floor(elapsed / 60_000);
}

export interface BackgroundWorkSecondLineSegment {
  readonly text: string;
  /** The error reason, the only words on the line drawn in the failure colour. */
  readonly bad: boolean;
}

/**
 * The second line: the progress sentence, then the silence note when the data supports one.
 * Returns nothing when the row has neither, so the row stays a single line.
 */
export function backgroundWorkSecondLine(
  row: Pick<
    BackgroundWorkRowInput,
    "progress" | "lastOutputAtMs" | "errorReason" | "repo" | "machine" | "grandchildCount"
  >,
  nowMs: number,
): ReadonlyArray<BackgroundWorkSecondLineSegment> | null {
  // Parts are joined with " · ": where the row runs (other computers only), the progress
  // sentence, the silence note, and the delegation note.
  const parts: BackgroundWorkSecondLineSegment[][] = [];
  if (row.machine !== null) {
    parts.push([
      { text: row.repo === null ? row.machine : `${row.repo} · ${row.machine}`, bad: false },
    ]);
  }
  const progress = row.progress?.trim() ?? "";
  if (progress.length > 0) {
    const reason = row.errorReason?.trim() ?? "";
    const at = reason.length > 0 ? progress.indexOf(reason) : -1;
    const part: BackgroundWorkSecondLineSegment[] = [];
    if (at === -1) {
      part.push({ text: progress, bad: false });
    } else {
      if (at > 0) part.push({ text: progress.slice(0, at), bad: false });
      part.push({ text: progress.slice(at, at + reason.length), bad: true });
      const rest = progress.slice(at + reason.length);
      if (rest.length > 0) part.push({ text: rest, bad: false });
    }
    parts.push(part);
  }
  const silentFor = backgroundWorkSilenceMinutes(row.lastOutputAtMs, nowMs);
  if (silentFor !== null) parts.push([{ text: `已 ${silentFor} 分钟无输出`, bad: false }]);
  if (row.grandchildCount > 0) {
    parts.push([{ text: `它还派了 ${row.grandchildCount} 个`, bad: false }]);
  }
  if (parts.length === 0) return null;
  return parts.flatMap((part, index) =>
    index === 0 ? part : [{ text: " · ", bad: false }, ...part],
  );
}

function rowTitle(source: BackgroundWorkSource, description: string | undefined): string {
  const text = description?.trim() ?? "";
  if (text.length === 0) {
    return source === "command" ? "命令" : "后台任务";
  }
  return source === "command" ? commandDisplayText(text) : formatSubagentDisplayTitle(text);
}

function isoOrNull(value: DateTime.Utc | null | undefined): string | null {
  return value === null || value === undefined ? null : DateTime.formatIso(value);
}

/**
 * Subagent rows. `updatedAt` changes on every status write, not only on output, so it is not a
 * last-output time; the silence line stays off rather than guessed. Stop eligibility matches
 * `ThreadRelationshipsControl` (Codex native subagents cannot be stopped; workflows use `stopWorkflow`).
 */
export function backgroundWorkRowsFromSubagents(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  options?: { readonly canOperateWorkflow?: boolean },
): ReadonlyArray<BackgroundWorkRowInput> {
  const canOperateWorkflow = options?.canOperateWorkflow ?? false;
  return subagents.map((subagent) => {
    // A failed row reads its reason instead of the last progress, so the reason is what the
    // second line can mark.
    const failed = subagent.status === "failed";
    const resultText = subagent.result?.trim() || null;
    let stop: BackgroundWorkStopTarget | null = null;
    if (subagent.workflow !== undefined) {
      if (
        canStopSubagentWorkflow({
          canOperateWorkflow,
          workflowStatus: subagent.status,
          origin: subagent.origin,
          driver: subagent.driver,
        })
      ) {
        stop = { kind: "workflow", threadId: subagent.threadId, subagentId: subagent.id };
      }
    } else if (
      canStopSubagent({
        origin: subagent.origin,
        driver: subagent.driver,
        runId: subagent.runId,
        nativeTaskRef: subagent.nativeTaskRef,
        nativeStatus: subagent.status,
        status: subagent.status,
        startedAt: subagent.startedAt,
      })
    ) {
      stop = { kind: "subagent", threadId: subagent.threadId, subagentId: subagent.id };
    }
    return {
      id: `subagent:${subagent.id}`,
      source: "subagent" as const,
      title: rowTitle("subagent", subagent.title ?? subagent.prompt),
      agentName: PROVIDER_DISPLAY_NAMES[subagent.driver] ?? subagent.driver,
      status: subagent.status,
      startedAt: isoOrNull(subagent.startedAt),
      completedAt: isoOrNull(subagent.completedAt),
      progress: failed && resultText !== null ? resultText : (subagent.progress ?? null),
      lastOutputAtMs: null,
      statusLabel: null,
      errorReason: failed ? resultText : null,
      stop,
      childThreadId: subagent.childThreadId,
      repo: null,
      machine: null,
      grandchildCount: 0,
    };
  });
}

/**
 * Command rows from the provider thread's background roster, pending and already finished.
 * Contracts carry no per-command stop RPC and no last-output timestamp (output streams on expand
 * without chunk timestamps), so both stay `null` rather than targeting the main turn or guessing.
 */
/**
 * Command rows from the provider thread's background roster, pending and already finished.
 * The agent slot shows the session's own agent name, matching the sidebar and composer.
 * Contracts carry no per-command stop RPC and no last-output timestamp (output streams on expand
 * without chunk timestamps), so both stay `null` rather than targeting the main turn or guessing.
 */
export function backgroundWorkRowsFromCommands(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  sessionAgentName: string | null,
): ReadonlyArray<BackgroundWorkRowInput> {
  const seen = new Set<string>();
  const rows: BackgroundWorkRowInput[] = [];
  for (const task of tasks) {
    if (task.kind !== "command" && task.kind !== "monitor") continue;
    if (seen.has(task.taskId)) continue;
    seen.add(task.taskId);
    rows.push({
      id: `command:${task.taskId}`,
      source: "command",
      title: rowTitle("command", task.description ?? task.command),
      agentName: sessionAgentName,
      statusLabel: null,
      status: task.status ?? "running",
      startedAt: isoOrNull(task.startedAt),
      completedAt: isoOrNull(task.completedAt),
      progress: null,
      lastOutputAtMs: null,
      errorReason: null,
      stop: null,
      childThreadId: null,
      repo: null,
      machine: null,
      grandchildCount: 0,
    });
  }
  return rows;
}

export interface BackgroundWorkChildSession {
  readonly threadId: ThreadId;
  readonly title: string | null;
  /** Server grouping (在做 / 卡住 / 做完). Internal only: it is mapped to a status word, never shown. */
  readonly phase: string;
  readonly activity: string;
  readonly needsYou?: boolean;
  readonly reason?: string;
  readonly conclusion?: string | null;
  readonly createdAtMs?: number;
  /** ISO time of the last summary change. */
  readonly updatedAt?: string;
  readonly repo?: string;
  /** Computer name; set only when the child runs on another computer. */
  readonly environmentLabel?: string;
  readonly grandchildCount?: number;
}

/** The server's reason for a child it flagged as silent (CHILD_SUMMARY_SILENCE_REASON). */
const SILENT_REASON = "没动静";

/**
 * Maps the server's internal grouping to a status the vocabulary table has a word for.
 * 在做 + 没动静 stays 运行中 (the second line says how long); 超时 and 失败 are 出错了.
 */
export function backgroundWorkChildStatus(child: {
  readonly phase: string;
  readonly reason?: string | undefined;
  readonly needsYou?: boolean | undefined;
  readonly conclusion?: string | null | undefined;
}): string {
  const reason = child.reason?.trim() ?? "";
  if (child.phase === "做完") return child.conclusion === "已取消" ? "cancelled" : "completed";
  if (reason === SILENT_REASON) return "running";
  if (reason.startsWith("等你批准")) return "needs_approval";
  if (
    reason === "在等你回答" ||
    reason.startsWith("等你") ||
    reason === "等待处理" ||
    reason === "要重新登录"
  ) {
    return "needs_answer";
  }
  if (child.phase === "在做") return reason === "排队中" ? "waiting" : "running";
  if (child.phase === "卡住") {
    // 失败, 超时, an unreachable computer, or any other stuck reason that needs a person.
    return reason === "失败" || reason === "超时" || child.needsYou === true ? "failed" : "running";
  }
  // A phase this build does not know gets no word rather than an invented one.
  return "unknown";
}

/**
 * Child sessions the two rosters above do not already show. A child that is itself a subagent is
 * one row, not two. The summary keeps no output stamp; a silent child's last output is at least
 * the idle window before the row flipped, which is what the silence line counts from.
 */
export function backgroundWorkRowsFromChildren(
  children: ReadonlyArray<BackgroundWorkChildSession>,
  alreadyShownThreadIds: ReadonlySet<string>,
): ReadonlyArray<BackgroundWorkRowInput> {
  return children
    .filter((child) => !alreadyShownThreadIds.has(child.threadId))
    .map((child) => {
      const status = backgroundWorkChildStatus(child);
      const updatedAtMs = child.updatedAt === undefined ? Number.NaN : Date.parse(child.updatedAt);
      const finished = !isActiveBackgroundWork(status);
      const silent = child.reason?.trim() === SILENT_REASON && Number.isFinite(updatedAtMs);
      return {
        id: `child:${child.threadId}`,
        source: "child" as const,
        title: rowTitle("child", child.title ?? undefined),
        agentName: null,
        status,
        statusLabel: status === "unknown" ? child.reason?.trim() || null : null,
        startedAt:
          child.createdAtMs !== undefined && child.createdAtMs > 0
            ? new Date(child.createdAtMs).toISOString()
            : null,
        completedAt:
          finished && Number.isFinite(updatedAtMs) ? new Date(updatedAtMs).toISOString() : null,
        progress: child.activity.trim() || null,
        lastOutputAtMs: silent ? updatedAtMs - CHILD_SUMMARY_IDLE_MS : null,
        errorReason: null,
        stop: null,
        childThreadId: child.threadId,
        repo: child.repo ?? null,
        machine: child.environmentLabel?.trim() || null,
        grandchildCount: child.grandchildCount ?? 0,
      };
    });
}

export interface BackgroundWorkSectionModel {
  readonly active: ReadonlyArray<BackgroundWorkRowInput>;
  /** Errored rows stay uncollapsed in the main list so failures remain visible immediately. */
  readonly failed: ReadonlyArray<BackgroundWorkRowInput>;
  /** Non-failed finished rows kept for the session, newest end first. */
  readonly completed: ReadonlyArray<BackgroundWorkRowInput>;
  /** Finished rows past the cap; counted but not rendered. */
  readonly droppedCompleted: number;
}

function byRecency(left: BackgroundWorkRowInput, right: BackgroundWorkRowInput): number {
  return Date.parse(right.completedAt ?? "") - Date.parse(left.completedAt ?? "");
}

/** Splits the gathered rows into active, uncollapsed failed, and collapsed finished lists. */
export function presentBackgroundWorkSection(
  rows: ReadonlyArray<BackgroundWorkRowInput>,
): BackgroundWorkSectionModel {
  const active = rows.filter((row) => isActiveBackgroundWork(row.status));
  const failed = rows.filter((row) => row.status === "failed").sort(byRecency);
  const finished = rows
    .filter((row) => !isActiveBackgroundWork(row.status) && row.status !== "failed")
    .sort(byRecency);
  return {
    active,
    failed,
    completed: finished.slice(0, BACKGROUND_WORK_COMPLETED_CAP),
    droppedCompleted: Math.max(0, finished.length - BACKGROUND_WORK_COMPLETED_CAP),
  };
}
