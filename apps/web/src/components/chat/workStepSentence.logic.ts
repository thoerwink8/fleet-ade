import * as DateTime from "effect/DateTime";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import {
  liveActivityToolStatus,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import { THOUGHT_PREVIEW_SOURCE_MAX_LENGTH } from "./TimelineWorkEntryRow.logic";
import { isBackgroundTurnItemType } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { collectToolFilePaths, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import type { WorkLogEntry } from "../../session-logic";

/**
 * One plain-language sentence per work-log step, built by rules from the tool kind and its
 * arguments. No model is called. A description the agent supplied itself wins over the rules.
 */

const SENTENCE_MAX_CHARS = 72;

type StepStatus = ReturnType<typeof liveActivityToolStatus>;

function clip(text: string, max = SENTENCE_MAX_CHARS): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Claude's built-in tools whose input carries a `description` that labels the call. */
const CLAUDE_DESCRIBED_TOOLS: ReadonlySet<string> = new Set(["Task", "Agent", "Monitor"]);

/**
 * The description the agent attached to this call: the server's `description` on a command item,
 * or the input description of a Claude Task, Agent or Monitor call. A command title is never one,
 * and neither is a `description` parameter of some other tool such as an MCP tool.
 */
export function agentGivenDescription(entry: WorkLogEntry): string | null {
  const payload = entry.structuredPayload;
  if (payload?.type === "command_execution") {
    const description = payload.description?.trim();
    return description ? clip(description) : null;
  }
  if (payload?.type === "dynamic_tool" && CLAUDE_DESCRIBED_TOOLS.has(payload.toolName ?? "")) {
    const description = asRecord(payload.input)?.description;
    if (typeof description === "string" && description.trim() !== "") return clip(description);
  }
  return null;
}

/** A command item whose text is only the provider's name for the tool, not a command. */
const PLACEHOLDER_COMMAND = /^(?:terminal|ran command|command|shell|bash)$/i;

function stepPaths(entry: WorkLogEntry): string[] {
  if ((entry.changedFiles?.length ?? 0) > 0) return [...entry.changedFiles!];
  const payload = entry.structuredPayload;
  if (payload?.type === "dynamic_tool") {
    const fromInput = collectToolFilePaths({ input: payload.input });
    if (fromInput.length > 0) return fromInput;
  }
  return collectToolFilePaths(asRecord(entry.toolData));
}

function baseName(path: string): string {
  return (
    path
      .replaceAll("\\", "/")
      .split("/")
      .findLast((part) => part !== "") ?? path
  );
}

function fileTarget(paths: readonly string[], noun: string): string {
  if (paths.length === 0) return noun;
  if (paths.length === 1) return baseName(paths[0]!);
  return `${paths.length} 个文件`;
}

function verbFor(
  status: StepStatus,
  words: { doing: string; done: string; failed: string },
): string {
  if (status === "inProgress") return words.doing;
  if (status === "failed") return words.failed;
  if (status === "declined") return "已拒绝";
  if (status === "stopped") return "已停止";
  return words.done;
}

function withStatus(text: string, status: StepStatus): string {
  if (status === "failed") return `无法完成：${text}`;
  if (status === "declined") return `${text}（已拒绝）`;
  if (status === "stopped") return `${text}（已停止）`;
  return text;
}

export function describeWorkStep(
  entry: WorkLogEntry,
  options: { readonly active: boolean; readonly fallbackLabel: string },
): string {
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, options.active);
  if (entry.itemType === "reasoning") {
    const summary = clip(
      liveThoughtLine((entry.detail ?? "").slice(0, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)),
      96,
    );
    return summary || (status === "inProgress" ? "正在思考" : "已思考");
  }
  const presentation = resolveWorkEntryToolPresentation({
    ...entry,
    toolLifecycleStatus: status,
  });
  if (presentation) return presentation.displayName;

  const description = agentGivenDescription(entry);
  if (description) return withStatus(description, status);

  switch (toolGroupAction(entry)) {
    case "command": {
      const raw = commandDisplayText(entry.rawCommand ?? entry.command ?? "").trim();
      // ACP falls back to the tool's own name when it has no command to show.
      const command = PLACEHOLDER_COMMAND.test(raw) ? "" : clip(raw, 56);
      const verb = verbFor(status, { doing: "正在运行", done: "运行了", failed: "无法运行" });
      return command ? `${verb} ${command}` : `${verb}一条命令`;
    }
    case "read": {
      const target = fileTarget(stepPaths(entry), "文件");
      return `${verbFor(status, { doing: "正在读", done: "读了", failed: "无法读取" })} ${target}`;
    }
    case "edit": {
      const target = fileTarget(stepPaths(entry), "文件");
      return `${verbFor(status, { doing: "正在修改", done: "修改了", failed: "无法修改" })} ${target}`;
    }
    case "code-search": {
      const label = formatSearchToolLabel(asRecord(entry.toolData));
      // The label reads 「在 X 中搜索 Y」 when it has a target, so 正在 must not repeat 在.
      const progressive = label?.startsWith("在 ") ? label.slice(1) : label;
      return label
        ? status === "inProgress"
          ? `正在${progressive}`
          : status === "failed"
            ? `无法${label}`
            : `已${label}`
        : verbFor(status, { doing: "正在搜索代码", done: "搜索了代码", failed: "无法搜索代码" });
    }
    case "search": {
      const pattern =
        entry.structuredPayload?.type === "web_search"
          ? entry.structuredPayload.patterns?.[0]
          : undefined;
      const base = verbFor(status, {
        doing: "正在搜索网页",
        done: "搜索了网页",
        failed: "无法搜索网页",
      });
      return pattern ? `${base}：${clip(pattern, 40)}` : base;
    }
    case "thread-create":
      return verbFor(status, { doing: "正在创建会话", done: "创建了会话", failed: "无法创建会话" });
    default:
      return options.fallbackLabel;
  }
}

/** Where a background task stands: still running, finished, or ended without finishing. */
export type BackgroundState = "running" | "completed" | "ended";

/**
 * What counts as background work, from the same sources as the background task area: the
 * provider's roster (pending and completed, with each task's own status, keyed by item id, native
 * id and task id), the tasks the area lists as running, and when each run ended. A wake flag on a
 * command says nothing about it, because Codex sets one on every ordinary command.
 */
export interface BackgroundWorkIndex {
  readonly states: ReadonlyMap<string, BackgroundState>;
  readonly runEndedAt: ReadonlyMap<string, number>;
}

function stateOfEntry(entry: WorkLogEntry): BackgroundState {
  if (entry.toolLifecycleStatus === "completed") return "completed";
  if (entry.toolLifecycleStatus === "inProgress") return "running";
  return "ended";
}

/**
 * Null for ordinary foreground work. The roster decides first, because a Claude background Bash
 * returns its tool result the moment it starts while the task itself keeps running. Without a
 * roster entry, a monitor command (ACP and Grok) or a step that outlived its run is background.
 */
export function backgroundStateOf(
  entry: WorkLogEntry,
  index: BackgroundWorkIndex | undefined,
): BackgroundState | null {
  const payload = entry.structuredPayload;
  if (index !== undefined) {
    for (const id of [entry.id, payload?.id, payload?.nativeItemRef?.nativeId]) {
      const state = id == null ? undefined : index.states.get(id);
      if (state !== undefined) return state;
    }
  }
  if (payload?.type === "command_execution" && payload.monitor === true) return stateOfEntry(entry);
  const runEndedAt = payload?.runId == null ? undefined : index?.runEndedAt.get(payload.runId);
  const completedAt = payload?.completedAt;
  if (
    payload !== undefined &&
    isBackgroundTurnItemType(payload.type) &&
    runEndedAt !== undefined &&
    completedAt != null &&
    DateTime.toEpochMillis(completedAt) > runEndedAt
  ) {
    return stateOfEntry(entry);
  }
  return null;
}

/**
 * The one sentence a finished turn collapses to, such as
 * 「运行了 12 条命令、完成 2 个后台任务、1 个后台任务仍在运行」. Null when the turn ran neither.
 */
export function summarizeTurnWork(
  entries: ReadonlyArray<WorkLogEntry>,
  backgroundWork?: BackgroundWorkIndex,
): string | null {
  let commands = 0;
  let backgroundDone = 0;
  let backgroundRunning = 0;
  let backgroundEnded = 0;
  for (const entry of entries) {
    const background = backgroundStateOf(entry, backgroundWork);
    if (background !== null) {
      if (background === "completed") backgroundDone += 1;
      else if (background === "running") backgroundRunning += 1;
      else backgroundEnded += 1;
      continue;
    }
    if (entry.itemType === "command_execution") commands += 1;
  }
  const parts: string[] = [];
  if (commands > 0) parts.push(`运行了 ${commands} 条命令`);
  if (backgroundDone > 0) parts.push(`完成 ${backgroundDone} 个后台任务`);
  if (backgroundRunning > 0) parts.push(`${backgroundRunning} 个后台任务仍在运行`);
  if (backgroundEnded > 0) parts.push(`${backgroundEnded} 个后台任务无法完成`);
  return parts.length > 0 ? parts.join("、") : null;
}

/** Whole minutes only, so the status line never repaints per second. */
export function formatCoarseElapsed(startIso: string, nowMs: number): string {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - startMs) / 60_000);
  if (minutes < 1) return "已用不到 1 分钟";
  if (minutes < 60) return `已用 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `已用 ${hours} 小时` : `已用 ${hours} 小时 ${rest} 分钟`;
}
