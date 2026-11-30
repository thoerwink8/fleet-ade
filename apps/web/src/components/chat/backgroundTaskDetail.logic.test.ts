import { EnvironmentId, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DETAIL_COLUMN_MIN_CHAT_WIDTH,
  classifyRefreshFailure,
  correctionState,
  refreshStatusFromDetail,
  shouldRefreshSummaryOnOpen,
  subagentAcceptsMessages,
  fileDeltaText,
  firstInstructionText,
  openSessionTarget,
  processStepLines,
  promptNeedsFold,
  resolveDetailColumnLayout,
  resolveDetailPresentation,
  resolveSummaryBlock,
  subagentHasThread,
  totalDeltaText,
} from "./backgroundTaskDetail.logic";
import { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";

function column(width: number, padding = 48) {
  const container = { width, height: 800 };
  const card = resolveThreadDetailsCardLayout({
    container,
    lane: { padding, minChatWidth: 640 },
  });
  return { card, placement: resolveDetailColumnLayout({ container, lane: { padding }, card }) };
}

describe("resolveDetailColumnLayout", () => {
  it("sits left of the inline card and leaves the chat lane at least 480px at the 1440 window", () => {
    // 1440 window minus the 240px sidebar: a 1200px canvas.
    const { card, placement } = column(1200);
    expect(card).not.toBeNull();
    expect(placement).not.toBeNull();
    if (card === null || placement === null) return;
    expect(placement.x + placement.width + 12).toBe(card.x);
    expect(placement.y).toBe(card.y);
    expect(placement.height).toBe(card.height);
    const chatWidth = placement.x - 32 - 48;
    expect(chatWidth).toBeGreaterThanOrEqual(DETAIL_COLUMN_MIN_CHAT_WIDTH);
  });

  it.each([
    ["1024 window (784px canvas): the card itself is a popover", 784],
    ["a canvas where the lane would fall under 480px", 1150],
    ["390 phone", 390],
  ])("has no column: %s", (_name, width) => {
    expect(column(width).placement).toBeNull();
  });

  it("is null while the card has no inline placement", () => {
    expect(
      resolveDetailColumnLayout({ container: { width: 1600 }, lane: { padding: 48 }, card: null }),
    ).toBeNull();
  });
});

describe("promptNeedsFold", () => {
  it.each([
    ["short", "把登录页的错误提示改成中文。", false],
    ["six short lines", ["一", "二", "三", "四", "五", "六"].join("\n"), false],
    ["seven lines", ["一", "二", "三", "四", "五", "六", "七"].join("\n"), true],
    ["one long paragraph that wraps past six lines", "字".repeat(18 * 6 + 1), true],
    ["exactly six wrapped lines", "字".repeat(18 * 6), false],
  ])("%s", (_name, text, expected) => {
    expect(promptNeedsFold(text)).toBe(expected);
  });
});

describe("subagentHasThread", () => {
  // One row per provider: what each adapter's `exposesSubagentThreadIds` sets, and where it is set.
  it.each([
    [
      "codex native (CodexAdapterV2 exposesSubagentThreadIds: true)",
      "provider_native",
      "codex",
      true,
    ],
    ["grok native (provider-grok adapter: true)", "provider_native", "grok", true],
    ["claude native (ClaudeAdapterV2: false)", "provider_native", "claudeAgent", false],
    [
      "antigravity native (spreads ACP capabilities: false)",
      "provider_native",
      "antigravity",
      false,
    ],
    ["acp registry native (provider-acp adapter: false)", "provider_native", "acpRegistry", false],
    ["delegated child session on claude", "app_owned", "claudeAgent", true],
    ["delegated child session on codex", "app_owned", "codex", true],
  ] as const)("%s", (_name, origin, driver, expected) => {
    expect(subagentHasThread({ origin, driver, childThreadId: "child" })).toBe(expected);
  });

  it("needs a child thread id, unless the task runs on another computer", () => {
    expect(subagentHasThread({ origin: "app_owned", driver: "codex", childThreadId: null })).toBe(
      false,
    );
    expect(
      subagentHasThread({
        origin: "app_owned",
        driver: "codex",
        childThreadId: null,
        remoteThreadId: "there",
      }),
    ).toBe(true);
  });
});

describe("subagentAcceptsMessages", () => {
  it.each([
    ["codex own subagent", "provider_native", "codex", false],
    ["grok own subagent", "provider_native", "grok", false],
    ["claude own subagent", "provider_native", "claudeAgent", false],
    ["delegated child session", "app_owned", "codex", true],
  ] as const)("%s", (_name, origin, driver, expected) => {
    // Codex and Grok own subagents have a thread to read, but the server never takes a write.
    expect(subagentAcceptsMessages({ origin })).toBe(expected);
    if (origin === "provider_native" && (driver === "codex" || driver === "grok")) {
      expect(subagentHasThread({ origin, driver, childThreadId: "child" })).toBe(true);
    }
  });
});

describe("correctionState", () => {
  const base = {
    hasThread: true,
    acceptsMessages: true,
    canOperate: true,
    rowStatus: "running",
  } as const;
  it("says it interrupts the turn when the provider can only stop and restart", () => {
    expect(correctionState({ ...base, supportsActiveSteering: false })).toEqual({
      kind: "ready",
      note: "会打断它这一轮",
    });
    expect(correctionState(base)).toEqual({ kind: "ready", note: "会打断它这一轮" });
  });

  it("says it folds into the running turn when the provider supports active steering", () => {
    expect(correctionState({ ...base, supportsActiveSteering: true })).toEqual({
      kind: "ready",
      note: "会并进它正在做的这一轮",
    });
  });

  it.each(["completed", "failed", "needs_answer", "needs_approval"])(
    "still takes a message when the row is %s",
    (rowStatus) => {
      expect(correctionState({ ...base, rowStatus }).kind).toBe("ready");
    },
  );

  it.each([
    ["row cancelled", { rowStatus: "cancelled" }],
    ["row interrupted", { rowStatus: "interrupted" }],
    ["thread runtime cancelled", { runtimeStatus: "cancelled" }],
    ["thread runtime interrupted", { runtimeStatus: "interrupted" }],
  ])("writes 这条已经停了 and disables input: %s", (_name, patch) => {
    expect(correctionState({ ...base, ...patch })).toEqual({
      kind: "disabled",
      reason: "这条已经停了",
    });
  });

  it("is disabled with a reason when there is no thread or no write permission", () => {
    expect(correctionState({ ...base, hasThread: false })).toEqual({
      kind: "disabled",
      reason: "这个智能体不接收消息",
    });
    expect(correctionState({ ...base, acceptsMessages: false })).toEqual({
      kind: "disabled",
      reason: "这个智能体不接收消息",
    });
    expect(correctionState({ ...base, canOperate: false })).toEqual({
      kind: "disabled",
      reason: "没有这条子会话的写权限",
    });
  });
});

function turnItem(item: Record<string, unknown>, id: string): OrchestrationV2ProjectedTurnItem {
  return { sourceItemId: id, item } as unknown as OrchestrationV2ProjectedTurnItem;
}

describe("processStepLines and firstInstructionText", () => {
  const items = [
    turnItem({ type: "user_message", text: "  先读 README，再改登录页。  " }, "u1"),
    turnItem({ type: "reasoning", text: "想一想" }, "r1"),
    turnItem({ type: "file_search", pattern: "login" }, "s1"),
    turnItem({ type: "command_execution", input: "pnpm test\n--watch" }, "c1"),
    turnItem({ type: "file_change", fileName: "src/app/login.ts" }, "f1"),
    turnItem({ type: "web_search", patterns: ["react form"] }, "w1"),
    turnItem({ type: "assistant_message", text: "改好了。\n测试通过。" }, "a1"),
  ];

  it("keeps one short line per work item and leaves out items with nothing to say", () => {
    expect(processStepLines(items).map((line) => line.text)).toEqual([
      "查了 login",
      "跑了 pnpm test",
      "改了 login.ts",
      "查了 react form",
      "改好了。",
    ]);
  });

  it("keeps the newest 40", () => {
    const many = Array.from({ length: 45 }, (_, index) =>
      turnItem({ type: "file_change", fileName: `f${index}.ts` }, `i${index}`),
    );
    const lines = processStepLines(many);
    expect(lines).toHaveLength(40);
    expect(lines.at(-1)?.text).toBe("改了 f44.ts");
  });

  it("reads the instruction as the first user message", () => {
    expect(firstInstructionText(items)).toBe("先读 README，再改登录页。");
    expect(firstInstructionText(items.slice(1))).toBeNull();
  });
});

describe("small formatters", () => {
  it("writes line counts and totals", () => {
    expect(fileDeltaText({ additions: 12, deletions: 3 })).toBe("+12 −3");
    expect(
      totalDeltaText([
        { path: "a.ts", additions: 12, deletions: 3 },
        { path: "b.ts", additions: 1, deletions: 0 },
      ] as never),
    ).toBe("2 个文件 +13 −3");
  });

  it("opens a session on this computer in the side chat and another computer's on its page", () => {
    const here = EnvironmentId.make("here");
    expect(openSessionTarget({ environmentId: here, childEnvironmentId: null })).toBe("side-chat");
    expect(openSessionTarget({ environmentId: here, childEnvironmentId: here })).toBe("side-chat");
    expect(
      openSessionTarget({ environmentId: here, childEnvironmentId: EnvironmentId.make("there") }),
    ).toBe("page");
  });
});

describe("resolveDetailPresentation", () => {
  // One rule on the chat canvas width, no device width: the card needs room for a 640px lane, the
  // column needs 480px more. A window loses the sidebar's 240px before it reaches the canvas.
  const tierAt = (canvasWidth: number) => {
    const { card, placement } = column(canvasWidth);
    return resolveDetailPresentation({
      overviewInline: card !== null,
      columnFits: placement !== null,
    });
  };

  it("puts the 1440 window beside the card, the 1100px canvas over it, and the 1024 and 390 windows full screen", () => {
    expect(tierAt(1440 - 240)).toBe("column");
    expect(tierAt(1100)).toBe("merged");
    expect(tierAt(1024 - 240)).toBe("fullscreen");
    expect(tierAt(390)).toBe("fullscreen");
  });

  it("changes tier at the canvas width where the lane would drop under its minimum", () => {
    expect(tierAt(1011)).toBe("fullscreen");
    expect(tierAt(1012)).toBe("merged");
    expect(tierAt(1183)).toBe("merged");
    expect(tierAt(1184)).toBe("column");
  });
});

describe("resolveSummaryBlock", () => {
  const base = {
    summaryState: "ready" as const,
    activityNote: "在改登录页",
    outlook: "会改 2 个文件，约 16 行",
    drift: null,
    handback: null,
    hasSummary: true,
  };

  it("hides the whole block when the row is off, even if stale text is still present", () => {
    expect(
      resolveSummaryBlock({ ...base, summaryState: "off", drift: "跑题了", handback: "核对" }),
    ).toBeNull();
  });

  it("ready shows the note first, then the outlook", () => {
    expect(resolveSummaryBlock(base)?.lines).toEqual([
      { key: "note", text: "在改登录页" },
      { key: "outlook", text: "会改 2 个文件，约 16 行" },
    ]);
  });

  it("ready writes whichever of the two exists", () => {
    expect(resolveSummaryBlock({ ...base, outlook: null })?.lines).toEqual([
      { key: "note", text: "在改登录页" },
    ]);
    expect(resolveSummaryBlock({ ...base, activityNote: null })?.lines).toEqual([
      { key: "outlook", text: "会改 2 个文件，约 16 行" },
    ]);
  });

  it("ready with neither says there is no summary yet", () => {
    expect(resolveSummaryBlock({ ...base, activityNote: null, outlook: null })?.lines).toEqual([
      { key: "empty", text: "还没有摘要" },
    ]);
  });

  it("failed says it was not written and keeps the old note below", () => {
    expect(resolveSummaryBlock({ ...base, summaryState: "failed", outlook: null })?.lines).toEqual([
      { key: "failure", text: "摘要没写成" },
      { key: "note", text: "在改登录页" },
    ]);
    expect(
      resolveSummaryBlock({ ...base, summaryState: "failed", activityNote: null, outlook: null })
        ?.lines,
    ).toEqual([{ key: "failure", text: "摘要没写成" }]);
  });

  it("none writes an honest empty state without pointing at settings", () => {
    const lines = resolveSummaryBlock({
      ...base,
      summaryState: "none",
      activityNote: null,
      outlook: null,
    })?.lines;
    expect(lines).toEqual([{ key: "empty", text: "还没有摘要" }]);
  });

  it("unknown keeps the old display: outlook only, old empty text otherwise", () => {
    expect(resolveSummaryBlock({ ...base, summaryState: "unknown" })?.lines).toEqual([
      { key: "outlook", text: "会改 2 个文件，约 16 行" },
    ]);
    expect(
      resolveSummaryBlock({ ...base, summaryState: "unknown", outlook: null })?.lines[0]?.text,
    ).toBe("摘要：还没有。指挥设置里的摘要开着，它跑出第一步后会写");
    expect(
      resolveSummaryBlock({
        ...base,
        summaryState: "unknown",
        outlook: null,
        hasSummary: false,
      })?.lines[0]?.text,
    ).toBe("这个智能体不提供摘要");
  });

  it("drift appears only when it has a value", () => {
    expect(resolveSummaryBlock(base)?.drift).toBeNull();
    expect(resolveSummaryBlock({ ...base, drift: "  " })?.drift).toBeNull();
    expect(resolveSummaryBlock({ ...base, drift: "在改无关的配置" })?.drift).toBe("在改无关的配置");
  });

  it("handback shows only when not null", () => {
    expect(resolveSummaryBlock(base)?.handback).toBeNull();
    expect(resolveSummaryBlock({ ...base, handback: "已核对" })?.handback).toBe("已核对");
  });
});

describe("shouldRefreshSummaryOnOpen", () => {
  const open = { canRefresh: true, hasSummary: true, threadId: "t1", requestedFor: null };

  it("refreshes once when the pane opens with write permission", () => {
    expect(shouldRefreshSummaryOnOpen(open)).toBe(true);
  });

  it("does not refresh again for the same thread, however often the revision moves", () => {
    expect(shouldRefreshSummaryOnOpen({ ...open, requestedFor: "t1" })).toBe(false);
  });

  it("refreshes for a different thread in the same pane", () => {
    expect(shouldRefreshSummaryOnOpen({ ...open, requestedFor: "t0" })).toBe(true);
  });

  it("does not refresh without write permission", () => {
    expect(shouldRefreshSummaryOnOpen({ ...open, canRefresh: false })).toBe(false);
  });

  it("does not refresh a row with no summary source or no thread", () => {
    expect(shouldRefreshSummaryOnOpen({ ...open, hasSummary: false })).toBe(false);
    expect(shouldRefreshSummaryOnOpen({ ...open, threadId: null })).toBe(false);
  });
});

describe("classifyRefreshFailure", () => {
  it("reads an RPC defect as a server that does not know the method", () => {
    expect(
      classifyRefreshFailure({ _tag: "RpcClientError", reason: { _tag: "RpcClientDefect" } }),
    ).toBe("unsupported");
  });

  it("reads every other error as a failed write", () => {
    expect(classifyRefreshFailure(new Error("boom"))).toBe("failed");
    expect(
      classifyRefreshFailure({ _tag: "RpcClientError", reason: { _tag: "RpcClientTimeout" } }),
    ).toBe("failed");
    expect(classifyRefreshFailure(null)).toBe("failed");
  });
});

describe("refreshStatusFromDetail", () => {
  it("a returned detail in the failed state is a failed refresh", () => {
    expect(refreshStatusFromDetail({ summaryState: "failed" })).toBe("failed");
  });

  it("any other returned detail, or none, settles the refresh", () => {
    expect(refreshStatusFromDetail({ summaryState: "ready" })).toBe("idle");
    expect(refreshStatusFromDetail({ summaryState: "none" })).toBe("idle");
    expect(refreshStatusFromDetail(null)).toBe("idle");
  });
});

describe("resolveSummaryBlock while refreshing", () => {
  const base = {
    summaryState: "none" as const,
    activityNote: null,
    outlook: null,
    drift: null,
    handback: null,
    hasSummary: true,
    canRetry: true,
  };

  it("pending writes 正在写摘要 in place of the empty text and offers no retry", () => {
    const view = resolveSummaryBlock({ ...base, refresh: "pending" });
    expect(view?.lines).toEqual([{ key: "writing", text: "正在写摘要" }]);
    expect(view?.retry).toBe(false);
  });

  it("pending keeps the stored note and outlook below the waiting line", () => {
    const view = resolveSummaryBlock({
      ...base,
      summaryState: "ready",
      activityNote: "在改登录页",
      outlook: "会改 2 个文件",
      refresh: "pending",
    });
    expect(view?.lines).toEqual([
      { key: "writing", text: "正在写摘要" },
      { key: "note", text: "在改登录页" },
      { key: "outlook", text: "会改 2 个文件" },
    ]);
  });

  it("pending replaces a stored failure line", () => {
    const view = resolveSummaryBlock({ ...base, summaryState: "failed", refresh: "pending" });
    expect(view?.lines).toEqual([{ key: "writing", text: "正在写摘要" }]);
  });

  it("a failed call writes 摘要没写成 with a retry, whatever the stored state", () => {
    const view = resolveSummaryBlock({ ...base, summaryState: "ready", refresh: "failed" });
    expect(view?.lines).toEqual([{ key: "failure", text: "摘要没写成" }]);
    expect(view?.retry).toBe(true);
  });

  it("a stored failed state offers a retry", () => {
    expect(resolveSummaryBlock({ ...base, summaryState: "failed", refresh: "idle" })?.retry).toBe(
      true,
    );
  });

  it("no write permission shows the failure but no retry", () => {
    const view = resolveSummaryBlock({
      ...base,
      summaryState: "failed",
      refresh: "idle",
      canRetry: false,
    });
    expect(view?.lines).toEqual([{ key: "failure", text: "摘要没写成" }]);
    expect(view?.retry).toBe(false);
    expect(resolveSummaryBlock({ ...base, refresh: "failed", canRetry: false })?.retry).toBe(false);
  });

  it("no write permission and nothing pending shows the stored content only", () => {
    const view = resolveSummaryBlock({
      ...base,
      summaryState: "ready",
      activityNote: "在改登录页",
      refresh: "idle",
      canRetry: false,
    });
    expect(view?.lines).toEqual([{ key: "note", text: "在改登录页" }]);
    expect(view?.retry).toBe(false);
  });

  it("an old server that does not know the RPC shows the stored content with no failure or retry", () => {
    const view = resolveSummaryBlock({
      ...base,
      summaryState: "ready",
      activityNote: "在改登录页",
      refresh: "unsupported",
    });
    expect(view?.lines).toEqual([{ key: "note", text: "在改登录页" }]);
    expect(view?.retry).toBe(false);
    expect(
      resolveSummaryBlock({ ...base, summaryState: "unknown", refresh: "unsupported" })?.lines[0]
        ?.key,
    ).toBe("empty");
  });

  it("a row that is off stays hidden whatever the refresh did", () => {
    expect(resolveSummaryBlock({ ...base, summaryState: "off", refresh: "pending" })).toBeNull();
    expect(resolveSummaryBlock({ ...base, summaryState: "off", refresh: "failed" })).toBeNull();
  });

  it("without refresh input the old results stay", () => {
    const { canRetry: _drop, ...old } = base;
    expect(resolveSummaryBlock(old)?.retry).toBe(false);
  });
});
