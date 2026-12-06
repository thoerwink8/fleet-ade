import { describe, expect, it } from "vite-plus/test";

import { parseAssistantReplyOptions } from "./assistantReplyOptions.logic";

describe("parseAssistantReplyOptions", () => {
  it("parses a letter list with a Chinese 推荐 marker in the last paragraph", () => {
    const text = [
      "我看了一下，问题出在重试逻辑。",
      "",
      "A. 直接删掉重试：最简单，但网络抖动时会丢任务",
      "B. 限制重试次数（推荐）：改动小，能兜住偶发失败",
      "C. 引入队列重做：最完整，但工作量最大",
    ].join("\n");
    expect(parseAssistantReplyOptions(text)).toEqual([
      { label: "A", title: "直接删掉重试" },
      { label: "B", title: "限制重试次数", recommended: true },
      { label: "C", title: "引入队列重做" },
    ]);
  });

  it("parses an English numbered list with a (recommended) marker", () => {
    const text = [
      "Here are the options I see.",
      "",
      "1. Cache the responses in memory (recommended) - fastest to ship",
      "2. Write them to SQLite - survives restarts",
      "3. Sync them to the server - most complex",
    ].join("\n");
    expect(parseAssistantReplyOptions(text)).toEqual([
      { label: "1", title: "Cache the responses in memory", recommended: true },
      { label: "2", title: "Write them to SQLite" },
      { label: "3", title: "Sync them to the server" },
    ]);
  });

  it("parses markdown bullet and bold-labelled options", () => {
    const text = ["- **A** 保守修复：只改这一处", "- **B**（推荐）统一收口：之后不再踩"].join("\n");
    expect(parseAssistantReplyOptions(text)).toEqual([
      { label: "A", title: "保守修复" },
      { label: "B", title: "统一收口", recommended: true },
    ]);
  });

  it("rejects a list with no recommendation marker", () => {
    const text = ["A. 删掉重试", "B. 限制重试次数", "C. 引入队列"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects a list in a middle paragraph even when it carries a marker", () => {
    const text = [
      "A. 删掉重试",
      "B. 限制重试次数（推荐）",
      "C. 引入队列",
      "",
      "综上我建议走 B，你觉得呢？",
    ].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects a list when another paragraph follows it", () => {
    const text = [
      "先说一下背景。",
      "",
      "A. 删掉重试",
      "B. 限制重试次数（推荐）",
      "",
      "你想选哪个？",
    ].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects negated recommendations", () => {
    const text = ["1. In-memory cache (not recommended)", "2. SQLite store"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects lists with two recommended options", () => {
    const text = ["A. 删掉重试（推荐）", "B. 限制重试次数（推荐）"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects a single option", () => {
    expect(parseAssistantReplyOptions("A. 删掉重试（推荐）")).toBeNull();
  });

  it("rejects non-sequential labels", () => {
    const text = ["A. 删掉重试", "C. 引入队列（推荐）"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects labels that do not start at A or 1", () => {
    const text = ["2. 删掉重试（推荐）", "3. 引入队列"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects mixed letter and digit labels", () => {
    const text = ["A. 删掉重试", "2. 引入队列（推荐）"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects non-option lines inside the last paragraph", () => {
    const text = ["我推荐这样分：", "A. 删掉重试", "B. 限制重试次数（推荐）"].join("\n");
    expect(parseAssistantReplyOptions(text)).toBeNull();
  });

  it("rejects empty text and whitespace", () => {
    expect(parseAssistantReplyOptions("")).toBeNull();
    expect(parseAssistantReplyOptions("   \n\n  ")).toBeNull();
  });

  it("trims trailing whitespace when finding the last paragraph", () => {
    const text = ["A. 删掉重试", "B. 限制重试次数（推荐）", "", "   "].join("\n");
    expect(parseAssistantReplyOptions(text)).toEqual([
      { label: "A", title: "删掉重试" },
      { label: "B", title: "限制重试次数", recommended: true },
    ]);
  });

  it("caps long titles for the button", () => {
    const text = [
      "A. 用内存缓存所有响应并且定期落盘加上失败重试还有监控告警和审计日志报表导出（推荐）",
      "B. 写库",
    ].join("\n");
    const options = parseAssistantReplyOptions(text);
    expect(options).not.toBeNull();
    expect(options?.[0]?.title.length).toBeLessThanOrEqual(33);
    expect(options?.[0]?.title.endsWith("…")).toBe(true);
  });
});
