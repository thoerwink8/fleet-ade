import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const CREATED_AT = "2026-03-17T19:12:28.000Z";
const STEP_COUNT = 400;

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
  };
}

function command(
  index: number,
  status: "completed" | "inProgress",
  description: string | null,
): Entry {
  const input = `pnpm run step-${index}`;
  const id = `command-${index}`;
  return {
    id,
    kind: "work",
    createdAt: CREATED_AT,
    entry: {
      id,
      createdAt: CREATED_AT,
      runId,
      label: "已运行命令",
      command: input,
      rawCommand: input,
      requestKind: "command",
      itemType: "command_execution",
      tone: "tool",
      toolLifecycleStatus: status,
      structuredPayload: {
        type: "command_execution",
        title: null,
        ...(description === null ? {} : { description }),
        input,
        output: "ok",
        nativeItemRef: { driver: "claudeAgent", nativeId: id, strength: "strong" },
      },
    },
  } as unknown as Entry;
}

function liveTurn(): TimelineProps {
  const entries: Entry[] = [userPrompt()];
  for (let index = 0; index < STEP_COUNT; index += 1) {
    entries.push(command(index, "completed", index === 0 ? "安装依赖" : null));
  }
  entries.push(command(STEP_COUNT, "inProgress", null));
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
  };
}

describe("the live turn's three layers", () => {
  it("shows one status line, renders steps only when expanded, and keeps raw output a click away", async () => {
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(<MessagesTimeline {...liveTurn()} />, { container });

    // Layer 1: one line, in progressive tense, with minutes used and the expand control.
    const statusLine = screen.getByRole("button", { name: /正在运行 pnpm run step-400/ });
    await expect.element(statusLine).toBeVisible();
    const status = statusLine.element();
    // The minute figure itself is covered by the formatCoarseElapsed unit test.
    expect(status.textContent).toMatch(/已用.*(分钟|小时)/);
    expect(status.textContent).toContain("展开");
    expect(status.getAttribute("aria-expanded")).toBe("false");
    expect(status.getBoundingClientRect().height).toBeLessThan(40);

    // Folded: none of the 400 step rows exist, and the timer row draws nothing of its own.
    expect(document.querySelectorAll("[data-work-entry-id]").length).toBe(0);
    expect(document.body.textContent).not.toContain("运行了 pnpm run step-1");
    expect(document.querySelector('[data-timeline-row-kind="working"]')?.textContent ?? "").toBe(
      "",
    );

    // Layer 2: expanding lists the steps, one sentence each, in past tense once done.
    const stepRows = () => document.querySelectorAll("[data-work-entry-id]");
    (status as HTMLElement).click();
    await vi.waitFor(() => expect(stepRows().length).toBeGreaterThan(3));
    expect(status.getAttribute("aria-expanded")).toBe("true");
    expect(status.textContent).toContain("收起");
    const list = page.getByRole("region", { name: "工具调用" });
    await expect.element(list.getByText("安装依赖")).toBeVisible();
    expect(list.element().textContent).not.toContain("pnpm run step-0");
    // The list is virtualized: a few dozen rows, not four hundred.
    expect(stepRows().length).toBeLessThan(STEP_COUNT / 4);

    // Layer 3: the raw command and output show only after clicking one step.
    expect(list.element().textContent).not.toContain("ok");
    await list.getByText("安装依赖").click();
    await vi.waitFor(() => expect(list.element().textContent).toContain("pnpm run step-0"));
  });

  it("keeps the background-setup chip when the live status line carries the time", async () => {
    const props = liveTurn();
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(
      <MessagesTimeline
        {...props}
        worktreeSetup={
          {
            threadId: "thread-setup",
            phase: "running",
            startedAt: CREATED_AT,
            endedAt: null,
            branch: "feature",
            baseRef: "main",
            worktreePath: null,
            setupScript: null,
            stages: [{ id: "agent", status: "done" }],
            error: null,
            sequence: 3,
          } as never
        }
      />,
      { container },
    );
    await expect.element(screen.getByRole("button", { name: /后台设置仍在运行/ })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /正在运行 pnpm run step-400/ }))
      .toBeVisible();
  });

  it("lets the user close the fold of a finished turn after opening the list while it ran", async () => {
    const live = liveTurn();
    const finishedAt = "2026-03-17T19:14:00.000Z";
    const steps = [0, 1, 2].map((index) => command(index, "completed", null));
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(
      <MessagesTimeline
        {...live}
        timelineEntries={[userPrompt(), ...steps, command(3, "inProgress", null)]}
      />,
      { container },
    );
    const status = await vi.waitFor(() => {
      const element = document.querySelector('[data-timeline-row-kind="work-live"] button');
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    status.click();
    await vi.waitFor(() => expect(status.getAttribute("aria-expanded")).toBe("true"));

    const answer = {
      id: "entry-final",
      kind: "message",
      createdAt: finishedAt,
      message: {
        id: MessageId.make("assistant-final"),
        role: "assistant",
        text: "完成",
        runId,
        createdAt: finishedAt,
        updatedAt: finishedAt,
        streaming: false,
      },
    } as unknown as Entry;
    await screen.rerender(
      <MessagesTimeline
        {...live}
        isWorking={false}
        latestRun={{ runId, status: "completed", startedAt: CREATED_AT, completedAt: finishedAt }}
        activeTurnStartedAt={null}
        timelineEntries={[userPrompt(), ...steps, command(3, "completed", null), answer]}
      />,
    );
    const fold = () =>
      Array.from(document.querySelectorAll("button")).find((button) =>
        button.textContent?.startsWith("工作了"),
      );
    await vi.waitFor(() => expect(fold()?.getAttribute("aria-expanded")).toBe("true"));
    fold()!.click();
    await vi.waitFor(() => expect(fold()?.getAttribute("aria-expanded")).toBe("false"));
    expect(document.querySelectorAll("[data-work-entry-id]").length).toBe(0);
    fold()!.click();
    await vi.waitFor(() => expect(fold()?.getAttribute("aria-expanded")).toBe("true"));
  });
});
