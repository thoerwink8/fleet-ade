import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const settingsState = { toolCallVisibility: "showAll" as string };
vi.mock("../../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hooks/useSettings")>();
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    ...actual,
    useClientSettings: (select?: (s: unknown) => unknown) => {
      const s = {
        ...DEFAULT_CLIENT_SETTINGS,
        toolCallVisibility: settingsState.toolCallVisibility,
      };
      return select ? select(s) : s;
    },
  };
});

// Long in the past, so the silence note is already showing without touching the clock.
const CREATED_AT = "2026-03-17T19:12:28.000Z";
type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];
const runId = RunId.make("live-run");

function userPrompt(): Entry {
  return {
    id: "entry-user",
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make("user-1"),
      role: "user",
      text: "Fix the build",
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  } as unknown as Entry;
}

function assistant(text: string): Entry {
  const at = "2026-03-17T19:12:40.000Z";
  return {
    id: "entry-asst",
    kind: "message",
    createdAt: at,
    message: {
      id: MessageId.make("asst-1"),
      role: "assistant",
      text,
      runId,
      createdAt: at,
      updatedAt: at,
      streaming: false,
    },
  } as unknown as Entry;
}

function props(entries: Entry[]): TimelineProps {
  return {
    isWorking: true,
    listRef: createRef<LegendListRef | null>(),
    latestRun: { runId, status: "running", startedAt: CREATED_AT, completedAt: null },
    activeTurnStartedAt: CREATED_AT,
    timelineEntries: entries,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenTurnDiff: () => {},
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: EnvironmentId.make("environment-local"),
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  } as TimelineProps;
}

function midline(el: Element) {
  const rect = el.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

function measureLiveRow(labelText: string) {
  const label = Array.from(document.querySelectorAll("span")).find(
    (el) => el.className.includes("truncate") && (el.textContent ?? "").startsWith(labelText),
  );
  if (!label) throw new Error(`no live row label starting with ${labelText}`);
  const row = label.closest("div.min-h-6.w-full, button") as HTMLElement;
  const timer = Array.from(row.querySelectorAll("span")).find((el) =>
    el.className.includes("tabular-nums"),
  ) as HTMLElement;
  const note = row.querySelector('[role="status"]') as HTMLElement | null;
  return {
    rowHeight: row.getBoundingClientRect().height,
    labelMid: midline(label),
    timerMid: midline(timer),
    noteMid: note ? midline(note) : null,
    noteText: note?.textContent ?? "",
  };
}

const WIDTHS = [1440, 390];

async function mount(entries: Entry[], width: number) {
  await page.viewport(width, 800);
  const container = document.createElement("div");
  container.style.cssText = `height: 600px; width: ${width}px; display: flex; flex-direction: column;`;
  return render(<MessagesTimeline {...props(entries)} />, { container });
}

describe("the live row, one line under the status text", () => {
  it.each(WIDTHS)(
    "says it is still waiting for the model before any output, at %i",
    async (width) => {
      settingsState.toolCallVisibility = "showAll";
      await using screen = await mount([userPrompt()], width);
      await expect.element(screen.getByText("等待模型响应")).toBeVisible();
      await vi.waitFor(() =>
        expect(measureLiveRow("等待模型响应").noteText).toMatch(/^已 \d+ 分钟没有收到模型响应$/),
      );
      const row = measureLiveRow("等待模型响应");
      // Wide: one line. Narrow: only the orange note drops to its own line.
      expect(Math.abs(row.timerMid - row.labelMid)).toBeLessThan(6);
      if (width < 640) expect(row.noteMid! - row.labelMid).toBeGreaterThan(12);
      else expect(Math.abs(row.noteMid! - row.labelMid)).toBeLessThan(6);
    },
  );

  it.each(WIDTHS)("says the turn went quiet once it has produced output, at %i", async (width) => {
    settingsState.toolCallVisibility = "showAll";
    await using screen = await mount([userPrompt(), assistant("好的")], width);
    await expect.element(screen.getByText("正在思考")).toBeVisible();
    await vi.waitFor(() =>
      expect(measureLiveRow("正在思考").noteText).toMatch(/^已 \d+ 分钟无输出$/),
    );
  });

  it.each(WIDTHS)(
    "keeps the zen preview, time and arrow on one line when the text is long, at %i",
    async (width) => {
      settingsState.toolCallVisibility = "zen";
      const long =
        "我先看一下构建脚本和依赖版本，然后对照报错逐个排查，最后跑一遍测试确认修好了再告诉你结果".repeat(
          2,
        );
      await using _screen = await mount([userPrompt(), assistant(long)], width);
      await vi.waitFor(() => expect(measureLiveRow("我先看一下")).toBeTruthy());
      const row = measureLiveRow("我先看一下");
      expect(Math.abs(row.timerMid - row.labelMid)).toBeLessThan(6);
      expect(row.rowHeight).toBeLessThan(40);
    },
  );
});
