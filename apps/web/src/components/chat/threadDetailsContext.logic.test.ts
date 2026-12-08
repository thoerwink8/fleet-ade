import { ThreadId, type ThreadUsage, type ThreadUsageTotals } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildContextBar,
  buildContextDetailRows,
  type ContextDetailRow,
  type ContextDetailUsage,
} from "./threadDetailsContext.logic";

const NOW_MS = Date.parse("2026-11-21T10:00:00.000Z");

const totals = (patch: Partial<ThreadUsageTotals> = {}): ThreadUsageTotals => ({
  inputTokens: 0,
  cachedInputTokens: null,
  outputTokens: 0,
  costUsd: 0,
  pricedRecords: 1,
  unpricedRecords: 0,
  ...patch,
});

const threadUsage = (patch: {
  readonly self: ThreadUsageTotals;
  readonly subagents?: ThreadUsageTotals;
  readonly subagentCount?: number;
  readonly total?: ThreadUsageTotals;
}): ThreadUsage => ({
  threadId: ThreadId.make("thread-1"),
  self: patch.self,
  subagents: patch.subagents ?? null,
  subagentCount: patch.subagentCount ?? 0,
  total: patch.total ?? patch.self,
});

describe("buildContextDetailRows", () => {
  it.each<{
    readonly name: string;
    readonly usage: ContextDetailUsage;
    readonly nowMs: number;
    readonly expected: readonly ContextDetailRow[];
  }>([
    {
      name: "all fields present with future cache expiry",
      usage: {
        inputTokens: 100_000,
        cachedInputTokens: 82_000,
        outputTokens: 3_400,
        reasoningOutputTokens: null,
        promptCacheExpiresAt: "2026-11-21T10:05:00.000Z",
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "cache-hit",
          label: "缓存命中",
          fill: 82,
          value: "82%",
          tooltipLines: ["缓存命中：82%", "命中 82,000 / 输入 100,000 词元"],
        },
        {
          key: "turn-output",
          label: "本轮输出",
          fill: null,
          value: "3.4k",
          tooltipLines: ["本轮输出：3,400 词元"],
        },
        {
          key: "prompt-cache",
          label: "提示缓存",
          fill: null,
          value: "约 5 分钟后过期",
          tooltipLines: ["提示缓存：约 5 分钟后过期"],
        },
      ],
    },
    {
      name: "only usedTokens (all detail fields missing)",
      usage: {
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningOutputTokens: null,
        promptCacheExpiresAt: null,
      },
      nowMs: NOW_MS,
      expected: [],
    },
    {
      name: "inputTokens is 0 omits cache-hit row",
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 512,
        reasoningOutputTokens: null,
        promptCacheExpiresAt: null,
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "turn-output",
          label: "本轮输出",
          fill: null,
          value: "512",
          tooltipLines: ["本轮输出：512 词元"],
        },
      ],
    },
    {
      name: "promptCacheExpiresAt in the past shows expired",
      usage: {
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningOutputTokens: null,
        promptCacheExpiresAt: "2026-11-21T09:58:00.000Z",
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "prompt-cache",
          label: "提示缓存",
          fill: null,
          value: "已过期",
          tooltipLines: ["提示缓存：已过期"],
        },
      ],
    },
    {
      name: "includes reasoning tokens line in output tooltip",
      usage: {
        inputTokens: 50_000,
        cachedInputTokens: 25_000,
        outputTokens: 12_500,
        reasoningOutputTokens: 4_200,
        promptCacheExpiresAt: "2026-11-21T10:00:20.000Z",
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "cache-hit",
          label: "缓存命中",
          fill: 50,
          value: "50%",
          tooltipLines: ["缓存命中：50%", "命中 25,000 / 输入 50,000 词元"],
        },
        {
          key: "turn-output",
          label: "本轮输出",
          fill: null,
          value: "13k",
          tooltipLines: ["本轮输出：12,500 词元", "其中推理 4,200 词元"],
        },
        {
          key: "prompt-cache",
          label: "提示缓存",
          fill: null,
          value: "约 1 分钟后过期",
          tooltipLines: ["提示缓存：约 1 分钟后过期"],
        },
      ],
    },
    {
      name: "shows no rows while the thread's usage has not been answered",
      usage: { threadUsage: null },
      nowMs: NOW_MS,
      expected: [],
    },
    {
      name: "shows tokens and cost for a priced thread without a subagent row",
      usage: {
        threadUsage: threadUsage({
          self: totals({
            inputTokens: 12_400,
            cachedInputTokens: 9_000,
            outputTokens: 800,
            costUsd: 0.38,
          }),
        }),
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "session-input",
          label: "本会话输入",
          fill: null,
          value: "12k",
          tooltipLines: ["本会话输入：12,400 词元", "其中缓存命中 9,000 词元"],
        },
        {
          key: "session-output",
          label: "本会话输出",
          fill: null,
          value: "800",
          tooltipLines: ["本会话输出：800 词元"],
        },
        {
          key: "session-cost",
          label: "本会话花费",
          fill: null,
          value: "$0.38",
          tooltipLines: ["本会话花费：$0.38", "估算值，按用量页的价格表计算"],
        },
      ],
    },
    {
      name: "shows no rows when the provider reported nothing and no price exists",
      usage: {
        threadUsage: threadUsage({
          self: totals({
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            unpricedRecords: 1,
          }),
        }),
      },
      nowMs: NOW_MS,
      expected: [],
    },
    {
      name: "reads unknown, not zero, for the one channel the provider left out",
      usage: {
        threadUsage: threadUsage({
          self: totals({
            inputTokens: 100,
            outputTokens: null,
            costUsd: null,
            unpricedRecords: 1,
          }),
        }),
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "session-input",
          label: "本会话输入",
          fill: null,
          value: "100",
          tooltipLines: ["本会话输入：100 词元"],
        },
        {
          key: "session-output",
          label: "本会话输出",
          fill: null,
          value: "未知",
          tooltipLines: ["本会话输出：未知"],
        },
        {
          key: "session-cost",
          label: "本会话花费",
          fill: null,
          value: "未知",
          tooltipLines: [
            "本会话花费：未知",
            "估算值，按用量页的价格表计算",
            "这些模型没有价格表，花费未知",
          ],
        },
      ],
    },
    {
      name: "adds the subagent total, and marks a partly priced cost as a lower bound",
      usage: {
        threadUsage: threadUsage({
          self: totals({ inputTokens: 100, outputTokens: 10, costUsd: 0.004 }),
          subagents: totals({ inputTokens: 900, outputTokens: 90, costUsd: 1, unpricedRecords: 2 }),
          subagentCount: 3,
          total: totals({
            inputTokens: 1_000,
            outputTokens: 100,
            costUsd: 1.004,
            unpricedRecords: 2,
          }),
        }),
      },
      nowMs: NOW_MS,
      expected: [
        {
          key: "session-input",
          label: "本会话输入",
          fill: null,
          value: "100",
          tooltipLines: ["本会话输入：100 词元"],
        },
        {
          key: "session-output",
          label: "本会话输出",
          fill: null,
          value: "10",
          tooltipLines: ["本会话输出：10 词元"],
        },
        {
          key: "session-cost",
          label: "本会话花费",
          fill: null,
          value: "<$0.01",
          tooltipLines: ["本会话花费：<$0.01", "估算值，按用量页的价格表计算"],
        },
        {
          key: "session-total",
          label: "含子会话",
          fill: null,
          value: "至少 $1.00",
          tooltipLines: [
            "含 3 个子会话的合计：至少 $1.00",
            "输入 1,000 词元，输出 100 词元",
            "有 2 次调用没有价格表，未计入花费",
          ],
        },
      ],
    },
  ])("$name", ({ usage, nowMs, expected }) => {
    expect(buildContextDetailRows(usage, nowMs)).toEqual(expected);
  });
});

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const keysOf = (usage: Parameters<typeof buildContextBar>[0]) =>
  buildContextBar(usage)?.segments.map((segment) => segment.key) ?? null;

describe("buildContextBar", () => {
  it("splits a full report into four parts that add up to the window", () => {
    const bar = buildContextBar({
      maxTokens: 200_000,
      usedTokens: 103_400,
      inputTokens: 100_000,
      cachedInputTokens: 82_000,
      outputTokens: 3_400,
    });
    expect(bar?.segments.map((segment) => [segment.key, segment.tokens])).toEqual([
      ["cache", 82_000],
      ["fresh", 18_000],
      ["output", 3_400],
      ["remaining", 96_600],
    ]);
    expect(sum(bar?.segments.map((segment) => segment.tokens) ?? [])).toBe(200_000);
    expect(sum(bar?.segments.map((segment) => segment.percent) ?? [])).toBeCloseTo(100, 6);
    expect(bar?.tickPercent).toBeNull();
  });

  it("keeps the reported tokens and only shrinks the widths when used tokens exceed the window", () => {
    const bar = buildContextBar({
      maxTokens: 100_000,
      usedTokens: 130_000,
      inputTokens: 120_000,
      cachedInputTokens: 60_000,
      outputTokens: 10_000,
      autoCompactThreshold: 65_000,
    });
    expect(bar?.segments.map((segment) => [segment.key, segment.tokens])).toEqual([
      ["cache", 60_000],
      ["fresh", 60_000],
      ["output", 10_000],
      ["remaining", 0],
    ]);
    expect(sum(bar?.segments.map((segment) => segment.percent) ?? [])).toBeCloseTo(100, 6);
    expect(bar?.segments[0]?.percent).toBeCloseTo((60_000 / 130_000) * 100, 6);
    // The tick shares the shrunk scale, so it still sits where the threshold falls on the bar.
    expect(bar?.tickPercent).toBeCloseTo((65_000 / 130_000) * 100, 6);
    expect(bar?.thresholdTokens).toBe(65_000);
  });

  it("never reports a negative part when used tokens exceed the window", () => {
    const bar = buildContextBar({
      maxTokens: 200_000,
      usedTokens: 400_001,
      inputTokens: 400_000,
      cachedInputTokens: 1,
      outputTokens: 0,
    });
    expect(bar?.segments.every((segment) => segment.tokens >= 0 && segment.percent >= 0)).toBe(
      true,
    );
  });

  it("clamps cached tokens above input to the input", () => {
    const bar = buildContextBar({
      maxTokens: 1_000,
      usedTokens: 600,
      inputTokens: 500,
      cachedInputTokens: 900,
      outputTokens: 100,
    });
    expect(bar?.segments.map((segment) => [segment.key, segment.tokens])).toEqual([
      ["cache", 500],
      ["fresh", 0],
      ["output", 100],
      ["remaining", 400],
    ]);
  });

  it("leaves out a missing cache split and keeps the unexplained input as other", () => {
    const bar = buildContextBar({
      maxTokens: 1_000,
      usedTokens: 600,
      inputTokens: 500,
      cachedInputTokens: null,
      outputTokens: 100,
    });
    expect(bar?.segments.map((segment) => [segment.key, segment.tokens])).toEqual([
      ["output", 100],
      ["other", 500],
      ["remaining", 400],
    ]);
  });

  it("leaves out a missing output", () => {
    expect(
      keysOf({
        maxTokens: 1_000,
        usedTokens: 500,
        inputTokens: 500,
        cachedInputTokens: 200,
        outputTokens: null,
      }),
    ).toEqual(["cache", "fresh", "remaining"]);
  });

  it("returns null without a window size", () => {
    expect(
      buildContextBar({
        maxTokens: null,
        usedTokens: 500,
        inputTokens: 400,
        cachedInputTokens: 100,
        outputTokens: 100,
      }),
    ).toBeNull();
    expect(buildContextBar({ maxTokens: 0, usedTokens: 0, outputTokens: 1 })).toBeNull();
  });

  describe("tick", () => {
    const base = {
      maxTokens: 200_000,
      usedTokens: 1_000,
      inputTokens: 900,
      cachedInputTokens: 0,
      outputTokens: 100,
    };
    it.each<{
      readonly name: string;
      readonly threshold: number | null;
      readonly percent: number | null;
    }>([
      { name: "inside the window", threshold: 117_000, percent: 58.5 },
      { name: "none given", threshold: null, percent: null },
      { name: "zero", threshold: 0, percent: null },
      { name: "at the window", threshold: 200_000, percent: null },
      { name: "beyond the window", threshold: 300_000, percent: null },
    ])("$name", ({ threshold, percent }) => {
      const bar = buildContextBar({ ...base, autoCompactThreshold: threshold });
      expect(bar?.tickPercent ?? null).toBe(percent);
      expect(bar?.thresholdTokens ?? null).toBe(percent === null ? null : threshold);
    });
  });

  // One case per provider, with the fields that provider's adapter reports today.
  describe("provider field gaps", () => {
    it("Codex: input, cache, output and window, no threshold", () => {
      const bar = buildContextBar({
        maxTokens: 258_400,
        usedTokens: 52_000,
        inputTokens: 50_000,
        cachedInputTokens: 40_000,
        outputTokens: 2_000,
        autoCompactThreshold: null,
      });
      expect(bar?.segments.map((segment) => segment.key)).toEqual([
        "cache",
        "fresh",
        "output",
        "remaining",
      ]);
      expect(bar?.tickPercent).toBeNull();
    });

    it("Claude: full report with a threshold draws the tick", () => {
      const bar = buildContextBar({
        maxTokens: 1_000_000,
        usedTokens: 60_000,
        inputTokens: 58_000,
        cachedInputTokens: 50_000,
        outputTokens: 2_000,
        autoCompactThreshold: 117_000,
      });
      expect(bar?.tickPercent).toBeCloseTo(11.7, 6);
    });

    it("Claude: a post-compaction number has no split, so no bar", () => {
      expect(
        buildContextBar({
          maxTokens: 1_000_000,
          usedTokens: 20_000,
          autoCompactThreshold: 117_000,
        }),
      ).toBeNull();
    });

    it("Grok: used and window only, no bar", () => {
      expect(buildContextBar({ maxTokens: 256_000, usedTokens: 12_000 })).toBeNull();
    });

    it("ACP: used only, no window, no bar", () => {
      expect(buildContextBar({ usedTokens: 12_000 })).toBeNull();
    });

    it("Antigravity: nothing reported, no bar", () => {
      expect(buildContextBar({})).toBeNull();
    });
  });
});
