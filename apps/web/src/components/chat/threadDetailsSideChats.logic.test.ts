import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentSideChatsGroup } from "./threadDetailsSideChats.logic";

const chat = (
  id: string,
  patch: Partial<{ title: string; status: string | null; createdAtMs: number }> = {},
) => ({
  id: ThreadId.make(id),
  title: id,
  status: "idle" as string | null,
  createdAtMs: 0,
  ...patch,
});

const present = (
  chats: Parameters<typeof presentSideChatsGroup>[0]["chats"],
  open: string[] = [],
) => presentSideChatsGroup({ chats, openThreadIds: new Set(open) });

describe("presentSideChatsGroup", () => {
  it("has no group when the session has no side chat", () => {
    expect(present([])).toBeNull();
  });

  it("counts running side chats in the heading, and drops the count at zero", () => {
    const group = present([
      chat("a", { status: "running" }),
      chat("b", { status: "starting" }),
      chat("c", { status: "queued" }),
      chat("d", { status: "idle" }),
    ]);
    expect(group?.heading).toBe("侧聊 · 2 个运行中");
    expect(present([chat("a", { status: "queued" })])?.heading).toBe("侧聊");
  });

  it("writes the status words from the terms table", () => {
    const words = (status: string | null) =>
      present([chat("a", { status })], ["a"])?.rows[0]?.statusWord;
    expect(words("running")).toBe("运行中");
    expect(words("preparing")).toBe("运行中");
    expect(words("queued")).toBe("等空位");
    expect(words("waiting")).toBe("等你处理");
    expect(words("failed")).toBe("出错了");
    expect(words("error")).toBe("出错了");
    expect(words("idle")).toBe("空闲");
    expect(words("completed")).toBe("空闲");
    expect(words(null)).toBe("空闲");
  });

  it("keeps a side chat with an open tab in the rows, and a closed idle one under 已关闭", () => {
    const group = present([chat("open"), chat("shut")], ["open"]);
    expect(group?.rows.map((row) => row.id)).toEqual(["open"]);
    expect(group?.closed.map((row) => row.id)).toEqual(["shut"]);
  });

  it("does not file a running side chat under 已关闭 just because its tab is closed", () => {
    const group = present([chat("a", { status: "running" }), chat("w", { status: "waiting" })]);
    expect(group?.rows.map((row) => row.id)).toEqual(["a", "w"]);
    expect(group?.closed).toEqual([]);
  });

  it("keeps the group, with only the closed list, when every side chat is closed", () => {
    const group = present([chat("a"), chat("b", { status: "failed" })]);
    expect(group?.heading).toBe("侧聊");
    expect(group?.rows).toEqual([]);
    expect(group?.closed).toHaveLength(2);
  });

  it("orders each list newest first", () => {
    const group = present(
      [
        chat("old", { createdAtMs: 1 }),
        chat("new", { createdAtMs: 3 }),
        chat("mid", { createdAtMs: 2 }),
      ],
      ["old", "new", "mid"],
    );
    expect(group?.rows.map((row) => row.id)).toEqual(["new", "mid", "old"]);
  });
});
