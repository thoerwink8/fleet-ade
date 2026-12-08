import { expect, it } from "vite-plus/test";

import "~/index.css";

import { ThreadId } from "@t3tools/contracts";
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
  const threadUsage =
    cost === null
      ? null
      : {
          threadId: ThreadId.make("thread-1"),
          self: {
            inputTokens: 1_000,
            cachedInputTokens: null,
            outputTokens: 100,
            costUsd: cost,
            pricedRecords: 1,
            unpricedRecords: 0,
          },
          subagents: null,
          subagentCount: 0,
          total: {
            inputTokens: 1_000,
            cachedInputTokens: null,
            outputTokens: 100,
            costUsd: cost,
            pricedRecords: 1,
            unpricedRecords: 0,
          },
        };
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  document.body.append(container);
  return render(<ThreadDetailsContext usage={usage} threadUsage={threadUsage} />, { container });
}

// The card is 280px inline and at most 296px as a popover.
it.each([280, 296])(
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
    const tickRect = tick!.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    expect((tickRect.left + tickRect.width / 2 - trackRect.left) / trackRect.width).toBeCloseTo(
      117_000 / 200_000,
      2,
    );

    const legend = bar!.lastElementChild as HTMLElement;
    // The tick reaches past the track on both sides by the same amount and stops above the legend.
    expect(trackRect.top - tickRect.top).toBeCloseTo(tickRect.bottom - trackRect.bottom, 1);
    expect(tickRect.bottom).toBeLessThanOrEqual(legend.getBoundingClientRect().top);
    expect(getComputedStyle(legend).fontSize).toBe("12px");
    expect(getComputedStyle(legend.firstElementChild!).fontSize).toBe("12px");
    expect(bar!.scrollWidth).toBeLessThanOrEqual(bar!.clientWidth);
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);

    // The four-part bar replaces the single used bar: the context row has no 3px track or tick.
    const contextRow = screen.container.querySelector<HTMLElement>('[aria-label^="上下文:"]')!;
    expect(contextRow.querySelector('[class*="h-[3px]"]')).toBeNull();
    expect(contextRow.querySelector("[aria-hidden]")).toBeNull();
    expect(bar!.querySelectorAll('[class*="w-px"][aria-hidden]')).toHaveLength(2);
  },
);

it("keeps every reported part at least 2px wide", async () => {
  await using screen = await mount(
    280,
    snapshot({
      maxTokens: 1_000_000,
      usedTokens: 99_366,
      inputTokens: 98_763,
      cachedInputTokens: 96_552,
      outputTokens: 603,
    }),
  );
  const segments = [...screen.container.querySelectorAll<HTMLElement>("[data-segment]")];
  expect(segments.map((segment) => segment.dataset.segment)).toEqual(["cache", "fresh", "output"]);
  for (const segment of segments) {
    expect(segment.getBoundingClientRect().width).toBeGreaterThanOrEqual(2);
  }
});

it("keeps the single used bar when the provider reports no split", async () => {
  await using screen = await mount(
    280,
    snapshot({
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      usedTokens: 12_000,
      autoCompactThreshold: 117_000,
    }),
  );
  expect(screen.container.querySelector('[data-testid="context-bar"]')).toBeNull();
  const contextRow = screen.container.querySelector<HTMLElement>('[aria-label^="上下文:"]')!;
  const track = contextRow.querySelector<HTMLElement>('[class*="h-[3px]"]');
  expect(track).not.toBeNull();
  expect(track!.getBoundingClientRect().height).toBe(3);
  const fill = track!.firstElementChild as HTMLElement;
  expect(fill.getBoundingClientRect().width).toBeGreaterThan(0);
  // The original tick still marks the threshold on that bar.
  expect(track!.querySelectorAll("[aria-hidden]")).toHaveLength(1);
});

// The fallback row's value "99k / 阈值 467k" is wider than the 208px card allows on one line.
it.each([208, 280, 296])(
  "keeps the single used row clear of the next row at %dpx",
  async (width) => {
    await using screen = await mount(
      width,
      snapshot({
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        maxTokens: 1_000_000,
        usedTokens: 99_366,
        autoCompactThreshold: 467_000,
      }),
      1.25,
    );
    const contextRow = screen.container.querySelector<HTMLElement>('[aria-label^="上下文:"]')!;
    const nextRow = screen.container.querySelector<HTMLElement>('[aria-label^="本会话花费:"]')!;
    expect(contextRow.textContent).toContain("阈值");
    expect(contextRow.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      nextRow.getBoundingClientRect().top,
    );
    // The value text itself must stay inside its row; a fixed-height row let it spill over.
    const value = contextRow.lastElementChild as HTMLElement;
    expect(value.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      nextRow.getBoundingClientRect().top,
    );
    expect(contextRow.scrollHeight).toBeLessThanOrEqual(contextRow.clientHeight);
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth);
  },
);

it("says there is no usage data once, instead of three rows that all read unknown", async () => {
  const empty = {
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    costUsd: null,
    pricedRecords: 0,
    unpricedRecords: 1,
  };
  await using screen = await render(
    <ThreadDetailsContext
      usage={null}
      threadUsage={{
        threadId: ThreadId.make("thread-1"),
        self: empty,
        subagents: null,
        subagentCount: 0,
        total: empty,
      }}
    />,
  );
  expect(screen.container.textContent).toContain("还没有用量数据");
  expect(screen.container.textContent).not.toContain("未知");
});
