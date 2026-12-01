import { describe, expect, it } from "vite-plus/test";

import {
  countWithHeldActions,
  heldActionOrigin,
  heldActionOutcomeText,
  heldActionProjectId,
  heldActionShown,
  heldActionTitle,
} from "./botHeldActions.logic";

describe("held action card text", () => {
  it("names the category the maintainer is being asked about", () => {
    expect(heldActionTitle({ category: "delete" })).toBe("暂缓动作 · 删除");
    expect(heldActionTitle({ category: "spend" })).toBe("暂缓动作 · 花钱");
  });

  it("links the thread it came from unless it is the one the bot works on now", () => {
    expect(heldActionOrigin({ originThreadId: "a", currentThreadId: "a" })).toEqual({
      kind: "current",
    });
    expect(heldActionOrigin({ originThreadId: "old", currentThreadId: "new" })).toEqual({
      kind: "thread",
      threadId: "old",
    });
  });

  it("words the action from its fields, never from the server's English summary", () => {
    const summary = "Recursive delete: rm -rf dist";
    expect(
      heldActionShown({ summary, action: { kind: "shell", command: "rm -rf ./dist" } }, null),
    ).toEqual({ kind: "code", text: "rm -rf ./dist" });
    const del = {
      summary,
      action: { kind: "t3-tool", name: "t3_project_delete", target: "p-1" },
    } as const;
    expect(heldActionShown(del, "demo")).toEqual({ kind: "text", text: "删除项目 demo" });
    expect(heldActionShown(del, null)).toEqual({ kind: "text", text: "删除项目 p-1" });
    expect(heldActionProjectId(del)).toBe("p-1");
    expect(
      heldActionShown({ summary, action: { kind: "mcp", server: "stripe", tool: "charge" } }, null),
    ).toEqual({ kind: "text", text: "stripe 的 charge" });
    expect(
      heldActionShown({ summary, action: { kind: "t3-tool", name: "other_tool" } }, null),
    ).toEqual({ kind: "code", text: "other_tool" });
    expect(heldActionProjectId({ action: { kind: "shell", command: "x" } })).toBeNull();
    expect(heldActionShown({ summary }, null)).toEqual({ kind: "code", text: summary });
  });

  it("turns an answer into a settled line and leaves idle and sending blank", () => {
    expect(heldActionOutcomeText({ status: "answered", resolution: "approve" })).toContain(
      "已批准",
    );
    expect(heldActionOutcomeText({ status: "answered", resolution: "decline" })).toContain(
      "已拒绝",
    );
    expect(heldActionOutcomeText({ status: "failed", message: "出错" })).toBe("出错");
    expect(heldActionOutcomeText({ status: "idle" })).toBeNull();
    expect(heldActionOutcomeText({ status: "sending", resolution: "approve" })).toBeNull();
  });
});

describe("header count", () => {
  it("adds the held actions to what waits on you and leaves running alone", () => {
    const counts = { running: 2, attention: 1 };
    expect(countWithHeldActions(counts, 3)).toEqual({ running: 2, attention: 4 });
    expect(countWithHeldActions(counts, 0)).toBe(counts);
  });
});
