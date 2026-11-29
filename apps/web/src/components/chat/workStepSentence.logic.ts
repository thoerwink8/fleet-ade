import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import {
  liveActivityToolStatus,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import { THOUGHT_PREVIEW_SOURCE_MAX_LENGTH } from "./TimelineWorkEntryRow.logic";
import { collectToolFilePaths, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import type { WorkLogEntry } from "../../session-logic";

/**
 * One plain-language sentence per work-log step, built by rules from the tool kind and its
 * arguments. No model is called. A description the agent supplied itself wins over the rules.
 */

const SENTENCE_MAX_CHARS = 72;
const CLAUDE_DRIVER = "claudeAgent";
const GENERIC_COMMAND_TITLES = new Set(["命令", "已运行命令"]);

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

/**
 * The description the agent attached to this call, if any. Only Claude's command calls carry one
 * (kept as the item title). Codex leaves the title empty, and ACP and Grok fill it with a
 * placeholder, the command itself or a terminal name, so those fall back to the rules. Other tools
 * may carry a description in their input.
 */
export function agentGivenDescription(entry: WorkLogEntry): string | null {
  const payload = entry.structuredPayload;
  if (payload?.type === "command_execution") {
    const title = payload.title?.trim();
    if (payload.nativeItemRef?.driver !== CLAUDE_DRIVER) return null;
    if (!title || GENERIC_COMMAND_TITLES.has(title)) return null;
    // A title that only repeats the command is not a description.
    if (title === payload.input.trim()) return null;
    return clip(title);
  }
  if (payload?.type === "dynamic_tool") {
    const description = asRecord(payload.input)?.description;
    if (typeof description === "string" && description.trim() !== "") return clip(description);
  }
  return null;
}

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

function statusSuffix(status: StepStatus): string {
  if (status === "failed") return "（失败）";
  if (status === "declined") return "（已拒绝）";
  if (status === "stopped") return "（已停止）";
  return "";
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
  if (description) return `${description}${statusSuffix(status)}`;

  switch (toolGroupAction(entry)) {
    case "command": {
      const command = clip(commandDisplayText(entry.rawCommand ?? entry.command ?? ""), 56);
      const verb = verbFor(status, { doing: "正在跑", done: "跑了", failed: "跑失败了" });
      return command ? `${verb} ${command}` : `${verb}一条命令`;
    }
    case "read": {
      const target = fileTarget(stepPaths(entry), "文件");
      return `${verbFor(status, { doing: "正在读", done: "读了", failed: "没读成" })} ${target}`;
    }
    case "edit": {
      const target = fileTarget(stepPaths(entry), "文件");
      return `${verbFor(status, { doing: "正在改", done: "改了", failed: "没改成" })} ${target}`;
    }
    case "code-search": {
      const label = formatSearchToolLabel(asRecord(entry.toolData));
      // The label reads 「在 X 中搜索 Y」 when it has a target, so 正在 must not repeat 在.
      const progressive = label?.startsWith("在 ") ? label.slice(1) : label;
      return label
        ? status === "inProgress"
          ? `正在${progressive}`
          : status === "failed"
            ? `没完成：${label}`
            : `已${label}`
        : verbFor(status, { doing: "正在搜索代码", done: "搜索了代码", failed: "搜索代码失败" });
    }
    case "search": {
      const pattern =
        entry.structuredPayload?.type === "web_search"
          ? entry.structuredPayload.patterns?.[0]
          : undefined;
      const base = verbFor(status, {
        doing: "正在搜索网页",
        done: "搜索了网页",
        failed: "搜索网页失败",
      });
      return pattern ? `${base}：${clip(pattern, 40)}` : base;
    }
    case "thread-create":
      return verbFor(status, { doing: "正在创建会话", done: "创建了会话", failed: "创建会话失败" });
    default:
      return options.fallbackLabel;
  }
}

/**
 * Ids the provider's own roster lists as background work: turn item ids, native item ids and task
 * ids from the thread's pending and completed background tasks. This is the only background signal;
 * a wake flag or monitor flag on a command says nothing about it, because Codex sets one on every
 * ordinary command.
 */
export type BackgroundTaskIds = ReadonlySet<string>;

function isBackgroundTask(entry: WorkLogEntry, ids: BackgroundTaskIds): boolean {
  if (ids.size === 0) return false;
  const payload = entry.structuredPayload;
  return (
    ids.has(entry.id) ||
    (payload !== undefined &&
      (ids.has(payload.id) ||
        (payload.nativeItemRef?.nativeId != null && ids.has(payload.nativeItemRef.nativeId))))
  );
}

/**
 * The one sentence a finished turn collapses to, such as 「跑了 12 条命令、完成 2 个后台任务」.
 * Null when the turn ran neither, so the caller keeps its plain duration label.
 */
export function summarizeTurnWork(
  entries: ReadonlyArray<WorkLogEntry>,
  backgroundTaskIds: BackgroundTaskIds = new Set(),
): string | null {
  let commands = 0;
  let backgroundDone = 0;
  for (const entry of entries) {
    if (isBackgroundTask(entry, backgroundTaskIds)) {
      if (entry.toolLifecycleStatus === "completed") backgroundDone += 1;
      continue;
    }
    if (entry.itemType !== "command_execution") continue;
    commands += 1;
  }
  const parts: string[] = [];
  if (commands > 0) parts.push(`跑了 ${commands} 条命令`);
  if (backgroundDone > 0) parts.push(`完成 ${backgroundDone} 个后台任务`);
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
