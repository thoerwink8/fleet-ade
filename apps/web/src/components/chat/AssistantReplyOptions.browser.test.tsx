import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { MessagesTimeline } from "./MessagesTimeline";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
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
    activeThreadEnvironmentId: ENVIRONMENT_ID,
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
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

const OPTION_REPLY = [
  "我看完了，重试逻辑是问题根源。",
  "",
  "A. 直接删掉重试：最简单，但网络抖动时会丢任务",
  "B. 限制重试次数（推荐）：改动小，能兜住偶发失败",
  "C. 引入队列重做：最完整，但工作量最大",
].join("\n");

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 640px; width: 760px; display: flex; flex-direction: column;";
  return render(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
    { container },
  );
}

describe("assistant reply options", () => {
  it("offers one button per option and clicking one sends 按 + its label", async () => {
    const onReplyWithOption = vi.fn(async () => {});
    await using screen = await renderTimeline(
      [
        message("帮我想几个方案", {}, "user-1"),
        message(OPTION_REPLY, { role: "assistant", runId: RunId.make("run-1") }, "reply-1"),
      ],
      { onReplyWithOption },
    );

    const row = await screen.getByTestId("assistant-reply-options");
    await expect.element(row).toBeVisible();
    const buttons = row.element().querySelectorAll("button");
    expect(buttons.length).toBe(3);
    expect(buttons[0]?.textContent).toContain("直接删掉重试");
    expect(buttons[1]?.textContent).toContain("限制重试次数");
    expect(buttons[1]?.textContent).toContain("推荐");

    await act(async () => (buttons[1] as HTMLButtonElement).click());
    await vi.waitFor(() => {
      expect(onReplyWithOption).toHaveBeenCalledWith("按 B");
    });
  });

  it("hides the buttons when the reply carries no recommendation marker", async () => {
    await using screen = await renderTimeline(
      [
        message("帮我想几个方案", {}, "user-1"),
        message(
          ["A. 直接删掉重试", "B. 限制重试次数"].join("\n"),
          { role: "assistant", runId: RunId.make("run-1") },
          "reply-1",
        ),
      ],
      { onReplyWithOption: vi.fn(async () => {}) },
    );
    await expect
      .poll(() => screen.container.querySelectorAll("button").length > 0, {
        message: "timeline settles",
      })
      .toBe(true);
    expect(screen.container.querySelector("[data-testid='assistant-reply-options']")).toBeNull();
  });

  it("hides the buttons once the user has answered", async () => {
    await using screen = await renderTimeline(
      [
        message("帮我想几个方案", {}, "user-1"),
        message(OPTION_REPLY, { role: "assistant", runId: RunId.make("run-1") }, "reply-1"),
        message("按 B", {}, "user-2"),
      ],
      { onReplyWithOption: vi.fn(async () => {}) },
    );
    expect(screen.container.textContent).toContain("按 B");
    expect(screen.container.querySelector("[data-testid='assistant-reply-options']")).toBeNull();
  });

  it("keeps the buttons disabled after a send and ignores a second click", async () => {
    const onReplyWithOption = vi.fn(async () => {});
    await using screen = await renderTimeline(
      [
        message("帮我想几个方案", {}, "user-1"),
        message(OPTION_REPLY, { role: "assistant", runId: RunId.make("run-1") }, "reply-1"),
      ],
      { onReplyWithOption },
    );
    const row = await screen.getByTestId("assistant-reply-options");
    const buttons = row.element().querySelectorAll("button");
    await act(async () => (buttons[1] as HTMLButtonElement).click());
    await act(async () => (buttons[0] as HTMLButtonElement).click());
    await vi.waitFor(() => {
      expect(onReplyWithOption).toHaveBeenCalledTimes(1);
    });
    expect(onReplyWithOption).toHaveBeenCalledWith("按 B");
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a failure toast and re-enables the buttons when sending fails", async () => {
    using toast = vi.spyOn(toastManager, "add");
    const onReplyWithOption = vi.fn(async () => {
      throw new Error("网络断开");
    });
    await using screen = await renderTimeline(
      [
        message("帮我想几个方案", {}, "user-1"),
        message(OPTION_REPLY, { role: "assistant", runId: RunId.make("run-1") }, "reply-1"),
      ],
      { onReplyWithOption },
    );
    const row = await screen.getByTestId("assistant-reply-options");
    const button = row.element().querySelectorAll("button")[1] as HTMLButtonElement;
    await act(async () => button.click());
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "无法发送回复" }));
    });
    expect(button.disabled).toBe(false);
  });

  it("shows no buttons when no reply callback is given", async () => {
    await using screen = await renderTimeline([
      message("帮我想几个方案", {}, "user-1"),
      message(OPTION_REPLY, { role: "assistant", runId: RunId.make("run-1") }, "reply-1"),
    ]);
    expect(screen.container.textContent).toContain("限制重试次数");
    expect(screen.container.querySelector("[data-testid='assistant-reply-options']")).toBeNull();
  });
});
