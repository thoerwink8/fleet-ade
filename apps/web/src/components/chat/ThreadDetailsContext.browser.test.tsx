import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

function snapshot(patch: Partial<ContextWindowSnapshot>): ContextWindowSnapshot {
  const maxTokens = patch.maxTokens ?? 200_000;
  const usedTokens = patch.usedTokens ?? 103_400;
  return {
    usedTokens,
    totalProcessedTokens: null,
    maxTokens,
    remainingTokens: maxTokens === null ? null : Math.max(0, maxTokens - usedTokens),
    usedPercentage: maxTokens === null ? null : (usedTokens / maxTokens) * 100,
    remainingPercentage: null,
    inputTokens: 100_000,
    cachedInputTokens: 82_000,
    outputTokens: 3_400,
    reasoningOutputTokens: null,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: true,
    autoCompactThreshold: null,
    cost: null,
    updatedAt: "2026-11-28T08:00:00.000Z",
    ...patch,
  };
}

async function mount(
  width: number,
  usage: ContextWindowSnapshot | null,
  cost: number | null = null,
) {
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  document.body.append(container);
  return render(<ThreadDetailsContext usage={usage} sessionCostUsd={cost} />, { container });
}

it.each([358, 296])(
  "draws four segments that fill the bar, without overflow, at %dpx",
  async (width) => {
    await using screen = await mount(width, snapshot({ autoCompactThreshold: 117_000 }), 1.25);
    const bar = screen.container.querySelector<HTMLElement>('[data-testid="context-bar"]');
    expect(bar).not.toBeNull();
    const track = bar!.firstElementChild as HTMLElement;
    expect(track.getBoundingClientRect().height).toBe(8);

    const segments = [...bar!.querySelectorAll<HTMLElement>("[data-segment]")];
    expect(segments.map((segment) => segment.dataset.segment)).toEqual([
      "cache",
      "fresh",
      "output",
    ]);
    const filled = segments.reduce(
      (sum, segment) => sum + segment.getBoundingClientRect().width,
      0,
    );
    expect(filled / track.getBoundingClientRect().width).toBeCloseTo(103_400 / 200_000, 2);

    const tick = bar!.querySelector<HTMLElement>('[data-testid="context-bar-tick"]');
    expect(tick).not.toBeNull();
    const tickCenter =
      tick!.getBoundingClientRect().left +
      tick!.getBoundingClientRect().width / 2 -
      track.getBoundingClientRect().left;
    expect(tickCenter / track.getBoundingClientRect().width).toBeCloseTo(117_000 / 200_000, 2);

    const legendText = bar!.lastElementChild as HTMLElement;
    expect(getComputedStyle(legendText).fontSize).toBe("12px");
    expect(bar!.scrollWidth).toBeLessThanOrEqual(bar!.clientWidth);
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
    expect(bar!.textContent).toContain("缓存前缀");
    expect(bar!.textContent).toContain("本轮新增");
    expect(bar!.textContent).toContain("最新输出");
    expect(bar!.textContent).toContain("剩余");
  },
);

it("draws no tick when the provider gives no compaction threshold", async () => {
  await using screen = await mount(358, snapshot({}));
  expect(screen.container.querySelector('[data-testid="context-bar"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-testid="context-bar-tick"]')).toBeNull();
});

it("falls back to the single used bar when the provider reports no split", async () => {
  await using screen = await mount(
    358,
    snapshot({
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      usedTokens: 12_000,
    }),
  );
  expect(screen.container.querySelector('[data-testid="context-bar"]')).toBeNull();
  expect(screen.container.textContent).toContain("上下文");
  expect(screen.container.textContent).not.toContain("缓存前缀");
  expect(screen.container.textContent).not.toContain("缓存命中");
});

it("shows only the cost row when the provider reports no context", async () => {
  await using screen = await mount(358, null, 0.4);
  expect(screen.container.querySelector('[data-testid="context-bar"]')).toBeNull();
  expect(screen.container.textContent).toContain("本会话花费");
  expect(screen.container.querySelector('[aria-label^="上下文:"]')).toBeNull();
});
