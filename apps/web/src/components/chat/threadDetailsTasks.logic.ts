import { CHILD_SUMMARY_IDLE_MS, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import type {
  EnvironmentId,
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
import { resolveModelDisplayName } from "@t3tools/client-runtime/model-display";
import * as DateTime from "effect/DateTime";

import { subagentAcceptsMessages, subagentHasThread } from "./backgroundTaskDetail.logic";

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
  | { readonly kind: "workflow"; readonly threadId: ThreadId; readonly subagentId: NodeId }
  /** A child session no subagent row stands for: its own thread is interrupted, on its own computer. */
  | {
      readonly kind: "thread";
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId | null;
    };

/**
 * What a row's stop control does right now. `none`: no control. `needs-write`: shown, greyed, and
 * says the write permission is what is missing. A row that is not active has no control at all.
 */
export type BackgroundWorkStopState =
  | { readonly kind: "none" }
  | { readonly kind: "ready" }
  | { readonly kind: "stopping" }
  | { readonly kind: "needs-write"; readonly reason: string };

export const STOP_NEEDS_WRITE_REASON = "没有写权限，不能停止它";

export function backgroundWorkStopState(
  row: Pick<BackgroundWorkRowInput, "status" | "stop">,
  input: { readonly stopping: boolean; readonly canOperate: boolean },
): BackgroundWorkStopState {
  if (row.stop === null || !isActiveBackgroundWork(row.status)) return { kind: "none" };
  if (input.stopping) return { kind: "stopping" };
  if (!input.canOperate) return { kind: "needs-write", reason: STOP_NEEDS_WRITE_REASON };
  return { kind: "ready" };
}

/** What the detail pane reads beyond the row itself. */
export interface BackgroundWorkDetailSource {
  /** The instruction as the parent wrote it (a subagent's `prompt`); null when the roster keeps none. */
  readonly prompt: string | null;
  /** Model display name: the summary's `agent.model`, else the subagent's model slug resolved. */
  readonly modelName: string | null;
  /** The thread whose steps and files can be read, and the computer it runs on (null: this one). */
  readonly thread: {
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId | null;
  } | null;
  /** Whether the parent may message the thread: only a delegated child takes one, never a provider's own subagent. */
  readonly acceptsMessages: boolean;
  /** A child summary row exists, so the server can answer a detail read for this thread. */
  readonly hasSummary: boolean;
  readonly goalSummary: string | null;
  readonly branch: string | null;
  /** The summary row's revision; a change re-reads the detail. */
  readonly revision: number | null;
}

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
  /**
   * The timeline row a click reveals: the subagent turn item's id. Null when the row has no
   * turn item of its own (a command, or a child session only the summary list knows about).
   */
  readonly timelineRowId: string | null;
  /** Repo name, set on child rows whose summary names one. Drives the per-repo filter. */
  readonly repo: string | null;
  /** Computer name, set only on rows running on another computer. */
  readonly machine: string | null;
  /** How many sessions this row's session delegated further down; 0 when none. */
  readonly grandchildCount: number;
  /**
   * The server's `needsYou`: a command or file approval is blocking it. Only child summaries carry
   * it. This is what 等你处理 counts, so the heading, the sidebar, and the fleet board agree.
   */
  readonly needsYou: boolean;
  /**
   * The thread id a child summary names this row by: the local child thread, or the thread on
   * the other computer (`remoteChild.threadId`). Two rows with the same id are one session.
   */
  readonly summaryThreadId: string | null;
  readonly detail?: BackgroundWorkDetailSource;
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

/**
 * Below this section width a task row no longer fits title, agent, time and stop on its first
 * line, so it sets itself in three lines: the title; the agent, the time, the status word and the
 * stop control; then the rest of the progress line. The 280px card and wider keep two lines.
 */
export const NARROW_TASK_SECTION_WIDTH = 240;

export function isNarrowTaskSection(width: number): boolean {
  return width > 0 && width < NARROW_TASK_SECTION_WIDTH;
}

export function isActiveBackgroundWork(status: string): boolean {
  return ACTIVE_STATUSES[status] === true;
}
/**
 * The section renders only when it has rows. A provider that never spawns subagents and a session
 * with no background work both produce no rows, so the block stays out of the card either way.
 */
export function backgroundWorkShown(rows: ReadonlyArray<unknown>): boolean {
  return rows.length > 0;
}

/** The timeline row a click reveals, or null when the row has none of its own. */
export function backgroundWorkTimelineTarget(
  row: Pick<BackgroundWorkRowInput, "timelineRowId">,
): string | null {
  return row.timelineRowId;
}

export interface BackgroundWorkCounts {
  /** Live rows that are 运行中 and not blocked on a person. */
  readonly running: number;
  /**
   * Live rows the server marks `needsYou` (a command or file approval blocks them). Waiting for an
   * answer, a past failure, a finished row, and a queued row never count, so the number can reach 0.
   */
  readonly attention: number;
}

export function backgroundWorkCounts(
  rows: ReadonlyArray<Pick<BackgroundWorkRowInput, "status" | "needsYou">>,
): BackgroundWorkCounts {
  let running = 0;
  let attention = 0;
  for (const row of rows) {
    if (!isActiveBackgroundWork(row.status)) continue;
    if (row.needsYou) attention += 1;
    else if (row.status === "running") running += 1;
  }
  return { running, attention };
}

/** The section heading of a commander session: "N 运行中 · M 等你处理". */
export function backgroundWorkHeading(counts: BackgroundWorkCounts): string {
  return `${counts.running} 运行中 · ${counts.attention} 等你处理`;
}

/**
 * A local project's repo written as owner/name, the shape other computers report. A project with
 * no git remote has no owner, so its title stands in.
 */
export function backgroundWorkRepoLabel(
  project:
    | {
        readonly title: string;
        readonly repositoryIdentity?:
          | {
              readonly owner?: string | undefined;
              readonly name?: string | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined,
): string | null {
  if (project === null || project === undefined) return null;
  const identity = project.repositoryIdentity;
  return identity?.owner && identity.name ? `${identity.owner}/${identity.name}` : project.title;
}

/** Repos present across the rows, sorted. The filter only appears when there are two or more. */
export function backgroundWorkRepoOptions(
  rows: ReadonlyArray<Pick<BackgroundWorkRowInput, "repo">>,
): ReadonlyArray<string> {
  const repos = new Set<string>();
  for (const row of rows) if (row.repo !== null) repos.add(row.repo);
  return repos.size >= 2 ? [...repos].toSorted((a, b) => a.localeCompare(b)) : [];
}

/**
 * `null`, or a repo no longer among the options, keeps every row. A row with no repo name at all
 * stays visible under every choice, so a filter never hides work it cannot place.
 */
export function filterBackgroundWorkByRepo<T extends Pick<BackgroundWorkRowInput, "repo">>(
  rows: ReadonlyArray<T>,
  repo: string | null,
  options: ReadonlyArray<string>,
): ReadonlyArray<T> {
  if (repo === null || !options.includes(repo)) return rows;
  return rows.filter((row) => row.repo === null || row.repo === repo);
}

/** Minute-level running time: "不到 1 分钟", "N 分钟", "N 小时". Short enough for the first line; no second ticks. */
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
  return `${Math.floor(minutes / 60)} 小时`;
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

export interface BackgroundWorkSecondLine {
  /** Segments in order; the first may be the status word. */
  readonly segments: ReadonlyArray<
    BackgroundWorkSecondLineSegment & { readonly status?: true; readonly key: number }
  >;
  readonly text: string;
}

/**
 * The whole second line: the status word first (nothing for 运行中), then where the row runs, the
 * progress sentence, the silence note, and the delegation note. The word is left out when a
 * later part already says it ("等你批准：…", "在等你回答"). Null when there is nothing to show.
 */
export function backgroundWorkSecondLineFor(
  row: Parameters<typeof backgroundWorkSecondLine>[0],
  nowMs: number,
  statusText: string | null,
): BackgroundWorkSecondLine | null {
  const body = backgroundWorkSecondLine(row, nowMs) ?? [];
  const bodyText = body.map((segment) => segment.text).join("");
  const lead = statusText !== null && !bodyText.includes(statusText);
  if (!lead && body.length === 0) return null;
  const segments: Array<BackgroundWorkSecondLineSegment & { readonly status?: true }> = [];
  if (lead) {
    segments.push({ text: statusText, bad: false, status: true });
    if (body.length > 0) segments.push({ text: " · ", bad: false });
  }
  segments.push(...body);
  let offset = 0;
  const keyed = segments.map((segment) => {
    const key = offset;
    offset += segment.text.length;
    return { ...segment, key };
  });
  return { segments: keyed, text: segments.map((segment) => segment.text).join("") };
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
 * the retired relationships panel (Codex native subagents cannot be stopped; workflows use `stopWorkflow`).
 */
export function backgroundWorkRowsFromSubagents(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  options?: {
    readonly canOperateWorkflow?: boolean;
    /** Resolves the model's display name from the provider's catalog; the raw slug without one. */
    readonly modelName?: (subagent: OrchestrationV2Subagent) => string;
  },
): ReadonlyArray<BackgroundWorkRowInput> {
  const canOperateWorkflow = options?.canOperateWorkflow ?? false;
  const modelName =
    options?.modelName ??
    ((subagent: OrchestrationV2Subagent) =>
      resolveModelDisplayName({ driverKind: subagent.driver, model: subagent.model }));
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
      timelineRowId: subagent.turnItemId ?? null,
      repo: null,
      machine: null,
      grandchildCount: 0,
      needsYou: false,
      summaryThreadId: subagent.childThreadId ?? subagent.remoteChild?.threadId ?? null,
      detail: {
        prompt: subagent.prompt.trim() || null,
        modelName: modelName(subagent) || null,
        thread: subagentHasThread({
          origin: subagent.origin,
          driver: subagent.driver,
          childThreadId: subagent.childThreadId,
          remoteThreadId: subagent.remoteChild?.threadId ?? null,
        })
          ? subagent.remoteChild !== undefined
            ? {
                threadId: subagent.remoteChild.threadId,
                environmentId: subagent.remoteChild.environmentId,
              }
            : subagent.childThreadId === null
              ? null
              : { threadId: subagent.childThreadId, environmentId: null }
          : null,
        acceptsMessages: subagentAcceptsMessages({ origin: subagent.origin }),
        hasSummary: false,
        goalSummary: null,
        branch: null,
        revision: null,
      },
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
      timelineRowId: null,
      repo: null,
      machine: null,
      grandchildCount: 0,
      needsYou: false,
      summaryThreadId: null,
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
  /** Who runs the child (display names). Absent on rows from older servers; the slot stays blank. */
  readonly agent?: { readonly provider: string; readonly model: string };
  /** The link to its computer is down or the lease moved; the reason is in `reason`. */
  readonly stale?: boolean;
  /** The computer the child runs on, set only when it is not this one. */
  readonly environmentId?: EnvironmentId;
  readonly goalSummary?: string;
  readonly branch?: string | null;
  readonly revision?: number;
}

function childDetailSource(
  child: BackgroundWorkChildSession,
  base?: BackgroundWorkDetailSource,
): BackgroundWorkDetailSource {
  return {
    prompt: base?.prompt ?? null,
    modelName: child.agent?.model ?? base?.modelName ?? null,
    thread: base?.thread ?? {
      threadId: child.threadId,
      environmentId: child.environmentId ?? null,
    },
    acceptsMessages: base?.acceptsMessages ?? true,
    hasSummary: true,
    goalSummary: child.goalSummary?.trim() || null,
    branch: child.branch ?? null,
    revision: child.revision ?? null,
  };
}

/** The server's reason for a child it flagged as silent (CHILD_SUMMARY_SILENCE_REASON). */
const SILENT_REASON = "没动静";
/** The server's generic reasons that say nothing beyond the status word. */
const GENERIC_FAILURE_REASON = "失败";

/**
 * Maps the server's internal grouping to a status the vocabulary table has a word for.
 * 没动静 and 超时 stay 运行中: the child may well still be running, and the second line says why.
 * A computer that cannot be reached stays 运行中 too, with the reason written on the line.
 */
export function backgroundWorkChildStatus(child: {
  readonly phase: string;
  readonly reason?: string | undefined;
  readonly needsYou?: boolean | undefined;
  readonly conclusion?: string | null | undefined;
  readonly stale?: boolean | undefined;
}): string {
  const reason = child.reason?.trim() ?? "";
  if (child.phase === "做完") return child.conclusion === "已取消" ? "cancelled" : "completed";
  if (reason === SILENT_REASON || reason === "超时") return "running";
  if (child.stale === true) return "running";
  // 等你确认 is the server's blocking approval for an MCP question, so it reads as an approval.
  if (reason.startsWith("等你批准") || reason.startsWith("等你确认")) return "needs_approval";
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
    // 失败, or a stuck reason that needs a person and names no wait we know.
    return reason === GENERIC_FAILURE_REASON || child.needsYou === true ? "failed" : "running";
  }
  // A phase this build does not know gets no word rather than an invented one.
  return "unknown";
}

type ChildRowFields = Pick<
  BackgroundWorkRowInput,
  | "status"
  | "statusLabel"
  | "progress"
  | "errorReason"
  | "lastOutputAtMs"
  | "repo"
  | "machine"
  | "grandchildCount"
  | "needsYou"
>;

function childRowFields(child: BackgroundWorkChildSession): ChildRowFields {
  const status = backgroundWorkChildStatus(child);
  const reason = child.reason?.trim() ?? "";
  const updatedAtMs = child.updatedAt === undefined ? Number.NaN : Date.parse(child.updatedAt);
  const silent = reason === SILENT_REASON && Number.isFinite(updatedAtMs);
  // A failed or unreachable child says why instead of repeating an old progress sentence; a bare
  // 失败 is the status word again, so the line stays empty.
  const explains = status === "failed" || child.stale === true;
  const errorReason =
    explains && reason.length > 0 && reason !== GENERIC_FAILURE_REASON ? reason : null;
  let progress = explains ? errorReason : child.activity.trim() || null;
  // A wait the status word already names ("等你确认", "在等你回答") is not written a second time;
  // a reason that carries detail ("等你批准：rm -rf dist") stays.
  const waiting = status === "needs_approval" || status === "needs_answer" || status === "waiting";
  if (waiting && !reason.includes("：") && progress === reason) progress = null;
  return {
    status,
    statusLabel: status === "unknown" ? reason || null : null,
    progress,
    errorReason,
    // The summary keeps no output stamp. The server flips a child to 没动静 after the idle
    // window with no output, so the last output was at least that long before the flip.
    lastOutputAtMs: silent ? updatedAtMs - CHILD_SUMMARY_IDLE_MS : null,
    repo: child.repo ?? null,
    machine: child.environmentLabel?.trim() || null,
    grandchildCount: child.grandchildCount ?? 0,
    needsYou: child.needsYou === true,
  };
}

/**
 * Folds each child summary into the subagent row of the same session: its thread id equals the
 * row's `childThreadId` or `remoteChild.threadId`. A live row takes the summary's status and labels
 * (title, agent, times, stop stay); an ended one keeps its final status and takes only the labels.
 */
export function applyChildSummaries(
  rows: ReadonlyArray<BackgroundWorkRowInput>,
  children: ReadonlyArray<BackgroundWorkChildSession>,
): { readonly rows: ReadonlyArray<BackgroundWorkRowInput>; readonly used: ReadonlySet<string> } {
  const byThread = new Map(children.map((child) => [String(child.threadId), child]));
  const used = new Set<string>();
  const merged = rows.map((row) => {
    const child = row.summaryThreadId === null ? undefined : byThread.get(row.summaryThreadId);
    if (child === undefined) return row;
    used.add(String(child.threadId));
    const fields = childRowFields(child);
    const labels = {
      repo: fields.repo ?? row.repo,
      machine: fields.machine,
      grandchildCount: fields.grandchildCount,
      agentName: row.agentName ?? child.agent?.provider ?? null,
    };
    const detail = childDetailSource(child, row.detail);
    if (!isActiveBackgroundWork(row.status)) return { ...row, ...labels, detail };
    return {
      ...row,
      ...fields,
      ...labels,
      detail,
      startedAt: row.startedAt ?? createdAtIso(child),
    };
  });
  return { rows: merged, used };
}

function createdAtIso(child: BackgroundWorkChildSession): string | null {
  return child.createdAtMs !== undefined && child.createdAtMs > 0
    ? new Date(child.createdAtMs).toISOString()
    : null;
}

/**
 * Child sessions no subagent row stands for. A finished one keeps no end time: the summary's
 * `updatedAt` moves whenever the pull request changes, so it is not when the work stopped.
 */
export function backgroundWorkRowsFromChildren(
  children: ReadonlyArray<BackgroundWorkChildSession>,
  alreadyShownThreadIds: ReadonlySet<string>,
): ReadonlyArray<BackgroundWorkRowInput> {
  return children
    .filter((child) => !alreadyShownThreadIds.has(child.threadId))
    .map((child) => ({
      id: `child:${child.threadId}`,
      source: "child" as const,
      title: rowTitle("child", child.title ?? undefined),
      agentName: child.agent?.provider ?? null,
      startedAt: createdAtIso(child),
      completedAt: null,
      // A child on a computer whose link is down cannot be reached from here; no dead control.
      stop:
        child.stale === true
          ? null
          : {
              kind: "thread" as const,
              threadId: child.threadId,
              environmentId: child.environmentId ?? null,
            },
      childThreadId: child.threadId,
      timelineRowId: null,
      summaryThreadId: child.threadId,
      detail: childDetailSource(child),
      ...childRowFields(child),
    }));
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

function recencyOf(row: BackgroundWorkRowInput): number {
  const at = Date.parse(row.completedAt ?? "");
  return Number.isFinite(at) ? at : 0;
}

function byRecency(left: BackgroundWorkRowInput, right: BackgroundWorkRowInput): number {
  return recencyOf(right) - recencyOf(left);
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
