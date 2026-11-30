import type {
  ChildSummaryFile,
  ChildSummaryState,
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ProviderDriverKind,
} from "@t3tools/contracts";

import { DETAILS_CARD_CLEARANCE } from "./chatCanvasLayout";

/**
 * The 后台任务 detail pane: what it can show for a row, and where it sits. Only maps existing
 * fields; a block with no source says what it waits for instead of inventing a value.
 */

/** Width of the detail column beside the overview card. */
export const DETAIL_COLUMN_WIDTH = 320;
export const DETAIL_COLUMN_GAP = 12;
/** The chat lane never gets narrower than this when the column opens; otherwise the pane opens in the row. */
export const DETAIL_COLUMN_MIN_CHAT_WIDTH = 480;
/** Instruction text folds past this many wrapped lines (15px/24px). */
export const PROMPT_FOLD_LINES = 6;
/** Wrapped characters per line at the column width minus its padding, used only to guess a fold. */
const PROMPT_CHARS_PER_LINE = 18;
export const PROCESS_STEP_CAP = 40;

export interface DetailColumnPlacement {
  readonly x: number;
  readonly right: number;
  readonly width: number;
  readonly y: number;
  readonly height: number;
}

/**
 * Where the detail column sits: left of the inline overview card, same top and height. Null when
 * the card is a popover, or when the chat lane would drop under the minimum with the column open.
 * It does not depend on whether the pane is open, so opening it never changes where it may sit.
 */
export function resolveDetailColumnLayout(input: {
  readonly container: { readonly width: number };
  readonly lane: { readonly padding: number };
  readonly card: {
    readonly right: number;
    readonly width: number;
    readonly y: number;
    readonly height: number;
  } | null;
}): DetailColumnPlacement | null {
  const { card } = input;
  if (card === null) return null;
  const right = card.right + card.width + DETAIL_COLUMN_GAP;
  const x = input.container.width - right - DETAIL_COLUMN_WIDTH;
  const chatWidth = x - DETAILS_CARD_CLEARANCE - input.lane.padding;
  if (chatWidth < DETAIL_COLUMN_MIN_CHAT_WIDTH) return null;
  return { x, right, width: DETAIL_COLUMN_WIDTH, y: card.y, height: card.height };
}

/**
 * Where the detail goes: `column` beside the inline card, `merged` over the card when the second
 * column does not fit, `fullscreen` over the drawer when the card itself does not fit inline.
 */
export type DetailPresentation = "column" | "merged" | "fullscreen";

export function resolveDetailPresentation(input: {
  /** Whether the overview is the inline card (true) or the right drawer (false). */
  readonly overviewInline: boolean;
  /** Whether `resolveDetailColumnLayout` found room for the column. */
  readonly columnFits: boolean;
}): DetailPresentation {
  if (!input.overviewInline) return "fullscreen";
  return input.columnFits ? "column" : "merged";
}

/** Whether a pane folds the instruction text: more than six lines, counting wraps of long lines. */
export function promptNeedsFold(text: string): boolean {
  let lines = 0;
  for (const line of text.split(/\r?\n/u)) {
    lines += Math.max(1, Math.ceil(Array.from(line).length / PROMPT_CHARS_PER_LINE));
    if (lines > PROMPT_FOLD_LINES) return true;
  }
  return false;
}

/**
 * Whether a subagent has a thread whose steps and files can be read. A delegated child session
 * (`app_owned`) is a real thread on every provider. A provider's own subagent has one only where
 * the adapter exposes thread ids: Codex and Grok set `exposesSubagentThreadIds: true`; Claude,
 * Antigravity (it spreads the ACP capabilities) and ACP agents set it false.
 */
const NATIVE_SUBAGENT_THREAD_DRIVERS: ReadonlySet<string> = new Set(["codex", "grok"]);

export function subagentHasThread(input: {
  readonly origin: "provider_native" | "app_owned";
  readonly driver: ProviderDriverKind | string;
  readonly childThreadId: string | null;
  readonly remoteThreadId?: string | null;
}): boolean {
  if (input.remoteThreadId != null) return true;
  if (input.childThreadId === null) return false;
  if (input.origin === "app_owned") return true;
  return NATIVE_SUBAGENT_THREAD_DRIVERS.has(input.driver);
}

/**
 * Whether the parent may send a message to a subagent's thread. The server rejects a write to a
 * provider's own subagent thread (read-only), so only a delegated child takes one.
 */
export function subagentAcceptsMessages(input: {
  readonly origin: "provider_native" | "app_owned";
}): boolean {
  return input.origin === "app_owned";
}

const STOPPED_STATUSES: Readonly<Record<string, true>> = {
  cancelled: true,
  interrupted: true,
  rolled_back: true,
};

export type CorrectionState =
  | { readonly kind: "ready"; readonly note: string }
  | { readonly kind: "disabled"; readonly reason: string };

/** A provider that folds the message into the running turn (`supportsActiveSteering`). */
export const CORRECTION_NOTE_MERGE = "会并进它正在做的这一轮";
/** A provider that can only stop the turn and start it again with the message. */
export const CORRECTION_NOTE_INTERRUPT = "会打断它这一轮";

/**
 * 跟它说一句 sends at once. A finished or failed session still takes it (it starts again); one
 * that was stopped or interrupted does not.
 */
export function correctionState(input: {
  readonly hasThread: boolean;
  /** False for a provider's own subagent: its thread can be read, never written. */
  readonly acceptsMessages: boolean;
  readonly canOperate: boolean;
  /** The row's own status word source, e.g. `running`, `completed`, `cancelled`. */
  readonly rowStatus: string;
  /** The child thread's runtime status when its shell is known. */
  readonly runtimeStatus?: string | null | undefined;
  /**
   * The child's provider `turns.supportsActiveSteering`, which the command policy prefers when it
   * is set. Unknown (no session read yet) is told as the interrupting case.
   */
  readonly supportsActiveSteering?: boolean | null | undefined;
}): CorrectionState {
  if (!input.hasThread || !input.acceptsMessages) {
    return { kind: "disabled", reason: "这个智能体不接收消息" };
  }
  if (
    STOPPED_STATUSES[input.rowStatus] === true ||
    (input.runtimeStatus != null && STOPPED_STATUSES[input.runtimeStatus] === true)
  ) {
    return { kind: "disabled", reason: "这条已经停了" };
  }
  if (!input.canOperate) {
    return { kind: "disabled", reason: "没有这条子会话的写权限" };
  }
  return {
    kind: "ready",
    note: input.supportsActiveSteering === true ? CORRECTION_NOTE_MERGE : CORRECTION_NOTE_INTERRUPT,
  };
}

export interface ProcessStepLine {
  readonly key: string;
  readonly text: string;
}

function firstLine(text: string | undefined, limit = 80): string {
  const line = text?.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  return Array.from(line).slice(0, limit).join("");
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/u);
  return parts[parts.length - 1] || path;
}

/**
 * One short line per work item of the child thread, oldest first, newest `PROCESS_STEP_CAP` kept.
 * Items with nothing to say (reasoning, notices, lifecycle rows) are left out.
 */
export function processStepLines(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<ProcessStepLine> {
  const lines: ProcessStepLine[] = [];
  for (const projected of items) {
    const item = projected.item;
    let text = "";
    switch (item.type) {
      case "file_change":
        text = `改了 ${baseName(item.fileName)}`;
        break;
      case "command_execution":
        text = `跑了 ${firstLine(item.input)}`;
        break;
      case "file_search":
        text = item.pattern ? `查了 ${firstLine(item.pattern)}` : "查了代码";
        break;
      case "web_search":
        text = item.patterns?.[0] ? `查了 ${firstLine(item.patterns[0])}` : "查了网页";
        break;
      case "assistant_message":
        text = firstLine(item.text);
        break;
      default:
        break;
    }
    if (text.length > 0) lines.push({ key: String(projected.sourceItemId), text });
  }
  return lines.slice(-PROCESS_STEP_CAP);
}

/** The first message a user (or the parent) sent into the thread: the instruction as written. */
export function firstInstructionText(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): string | null {
  for (const projected of items) {
    const item = projected.item;
    if (item.type === "user_message") {
      const text = item.text.trim();
      if (text.length > 0) return text;
    }
  }
  return null;
}

export function fileDeltaText(file: Pick<ChildSummaryFile, "additions" | "deletions">): string {
  return `+${file.additions} −${file.deletions}`;
}

export function totalDeltaText(files: ReadonlyArray<ChildSummaryFile>): string {
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return `${files.length} 个文件 +${additions} −${deletions}`;
}

/** The place a "打开会话" action goes: this computer's side-chat pane, or the other computer's page. */
export function openSessionTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly childEnvironmentId: EnvironmentId | null;
}): "side-chat" | "page" {
  return input.childEnvironmentId === null || input.childEnvironmentId === input.environmentId
    ? "side-chat"
    : "page";
}

export interface SummaryLine {
  readonly key: "writing" | "note" | "outlook" | "failure" | "empty";
  readonly text: string;
}

export interface SummaryBlockView {
  readonly lines: ReadonlyArray<SummaryLine>;
  /** Why the child looks off goal; null when there is none. Text only, no actions. */
  readonly drift: string | null;
  readonly handback: string | null;
  /** Whether the 重试 button is drawn next to a failure line. */
  readonly retry: boolean;
}

/** Where the open-time summary refresh stands. `unsupported` is a server that lacks the RPC. */
export type SummaryRefreshStatus = "idle" | "pending" | "failed" | "unsupported";

export const SUMMARY_WRITING_TEXT = "正在写摘要";
export const SUMMARY_FAILED_TEXT = "摘要没写成";

/**
 * Whether the pane should call `refreshChildSummary` now. It asks once per opened thread: the
 * caller records the thread id it asked for, so a revision change or a re-render never asks again.
 */
export function shouldRefreshSummaryOnOpen(input: {
  readonly canRefresh: boolean;
  readonly hasSummary: boolean;
  readonly threadId: string | null;
  readonly requestedFor: string | null;
}): boolean {
  return (
    input.canRefresh &&
    input.hasSummary &&
    input.threadId !== null &&
    input.requestedFor !== input.threadId
  );
}

/** A call error: an RPC defect is a server that does not know the method; the rest are failures. */
export function classifyRefreshFailure(error: unknown): "failed" | "unsupported" {
  if (typeof error === "object" && error !== null) {
    const { _tag, reason } = error as { _tag?: unknown; reason?: { _tag?: unknown } | null };
    if (_tag === "RpcClientError" && reason?._tag === "RpcClientDefect") return "unsupported";
  }
  return "failed";
}

/** What a refresh that returned a detail means: its own `failed` state is a failed refresh. */
export function refreshStatusFromDetail(
  detail: { readonly summaryState: ChildSummaryState } | null,
): "idle" | "failed" {
  return detail?.summaryState === "failed" ? "failed" : "idle";
}

/**
 * What the 摘要 block shows, by `summaryState` and the open-time refresh. Null means the block is
 * not drawn at all (the row is off). `unknown` is a server that predates the state: it keeps the
 * old display. `canRetry` is the write permission; without it the stored text shows and no button.
 */
export function resolveSummaryBlock(input: {
  readonly summaryState: ChildSummaryState;
  readonly activityNote: string | null;
  readonly outlook: string | null;
  readonly drift: string | null;
  readonly handback: string | null;
  readonly hasSummary: boolean;
  readonly refresh?: SummaryRefreshStatus;
  readonly canRetry?: boolean;
}): SummaryBlockView | null {
  if (input.summaryState === "off") return null;
  const refresh = input.refresh ?? "idle";
  const note = input.activityNote?.trim() || null;
  const outlook = input.outlook?.trim() ? input.outlook : null;
  const lines: SummaryLine[] = [];
  let retry = false;
  const failed = refresh === "failed" || (refresh !== "pending" && input.summaryState === "failed");
  if (refresh === "pending") {
    lines.push({ key: "writing", text: SUMMARY_WRITING_TEXT });
    if (input.summaryState === "ready" || input.summaryState === "failed") {
      if (note !== null) lines.push({ key: "note", text: note });
      if (outlook !== null) lines.push({ key: "outlook", text: outlook });
    }
  } else if (failed) {
    lines.push({ key: "failure", text: SUMMARY_FAILED_TEXT });
    if (input.summaryState === "failed" && note !== null) lines.push({ key: "note", text: note });
    retry = input.canRetry === true;
  } else {
    switch (input.summaryState) {
      case "ready":
        if (note !== null) lines.push({ key: "note", text: note });
        if (outlook !== null) lines.push({ key: "outlook", text: outlook });
        if (lines.length === 0) lines.push({ key: "empty", text: "还没有摘要" });
        break;
      case "none":
        lines.push({ key: "empty", text: "还没有摘要" });
        break;
      case "unknown":
        if (outlook !== null) lines.push({ key: "outlook", text: outlook });
        else
          lines.push({
            key: "empty",
            text: input.hasSummary
              ? "摘要：还没有。指挥设置里的摘要开着，它跑出第一步后会写"
              : "这个智能体不提供摘要",
          });
        break;
      case "failed":
        break;
    }
  }
  return {
    lines,
    drift: input.drift?.trim() || null,
    handback: input.handback?.trim() ? input.handback : null,
    retry,
  };
}
