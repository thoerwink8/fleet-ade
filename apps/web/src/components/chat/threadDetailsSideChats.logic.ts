import type { ThreadId } from "@t3tools/contracts";

export interface SideChatInput {
  readonly id: ThreadId;
  readonly title: string;
  /** The shell's run activity, else its thread status. */
  readonly status: string | null;
  readonly createdAtMs: number;
}

export interface SideChatRow {
  readonly id: ThreadId;
  readonly title: string;
  readonly statusWord: string;
}

export interface SideChatsGroup {
  readonly heading: string;
  /** Running, waiting, or with its tab open. */
  readonly rows: ReadonlyArray<SideChatRow>;
  /** No tab open and nothing going on: folded away, but still reachable. */
  readonly closed: ReadonlyArray<SideChatRow>;
}

type StatusWord = "运行中" | "等空位" | "等你处理" | "出错了" | "空闲";

function statusWordOf(status: string | null): StatusWord {
  switch (status) {
    case "running":
    case "starting":
    case "preparing":
    case "in_progress":
      return "运行中";
    case "queued":
    case "pending":
      return "等空位";
    case "waiting":
      return "等你处理";
    case "failed":
    case "error":
      return "出错了";
    default:
      return "空闲";
  }
}

const isBusy = (word: StatusWord) => word === "运行中" || word === "等空位" || word === "等你处理";

/**
 * The 侧聊 group of the session overview: this session's side chats, or null when it has none.
 * A side chat is closed when its tab is shut and it is neither running nor waiting for anything.
 */
export function presentSideChatsGroup(input: {
  readonly chats: ReadonlyArray<SideChatInput>;
  readonly openThreadIds: ReadonlySet<string>;
}): SideChatsGroup | null {
  if (input.chats.length === 0) return null;
  const rows: SideChatRow[] = [];
  const closed: SideChatRow[] = [];
  let running = 0;
  for (const chat of [...input.chats].sort((a, b) => b.createdAtMs - a.createdAtMs)) {
    const statusWord = statusWordOf(chat.status);
    if (statusWord === "运行中") running += 1;
    const row = { id: chat.id, title: chat.title, statusWord };
    (isBusy(statusWord) || input.openThreadIds.has(chat.id) ? rows : closed).push(row);
  }
  return { heading: running > 0 ? `侧聊 · ${running} 个运行中` : "侧聊", rows, closed };
}
