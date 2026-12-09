import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, PlanId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

let mockedRows: ReadonlyArray<{ readonly source: string; readonly status: string }> = [];

vi.mock(import("./useBackgroundWork"), async (original) => ({
  ...(await original()),
  useBackgroundWork: (() => ({
    projection: null,
    rows: mockedRows,
    childCount: 0,
    childrenFailed: false,
    counts: { running: 0, attention: 0 },
  })) as never,
}));

import { render } from "../../../test/render";
import { useRightPanelStore, selectThreadPanelVisibility } from "../../rightPanelStore";
import { useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { PinnedPlanCard } from "./PinnedPlanCard";
import type { PinnedPlanView } from "./PinnedPlanCard.logic";

const ref = scopeThreadRef(EnvironmentId.make("env-a"), ThreadId.make("thread-a"));

function plan(phase: PinnedPlanView["phase"]): PinnedPlanView {
  const steps = [
    { id: "s1", text: "读现有的计划卡和后台任务代码", status: "completed" as const },
    { id: "s2", text: "把子代理数接进计划卡", status: "running" as const },
    { id: "s3", text: "补测试并截图", status: "pending" as const },
  ];
  return {
    id: PlanId.make("plan-a"),
    runId: null,
    phase,
    steps,
    explanation: null,
    completedCount: 1,
    totalCount: 3,
    runningStep: steps[1]!,
  };
}

const running = (n: number) =>
  Array.from({ length: n }, () => ({ source: "subagent", status: "running" }));

function card(phase: PinnedPlanView["phase"] = "active") {
  return (
    <div className="p-4" style={{ width: 360 }}>
      <PinnedPlanCard threadRef={ref} presentation="popover" plan={plan(phase)} />
    </div>
  );
}

// Sets the rows the card reads and puts the shared stores back when the test ends.
function arrange(rows: typeof mockedRows): Disposable {
  mockedRows = rows;
  return {
    [Symbol.dispose]: () => {
      mockedRows = [];
      useBackgroundTaskDetailStore.getState().takeReveal(scopedThreadKey(ref));
      useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", false);
    },
  };
}

it("shows the running subagent count under the running step only", async () => {
  using _arranged = arrange([
    ...running(2),
    { source: "subagent", status: "waiting" },
    { source: "command", status: "running" },
    { source: "child", status: "running" },
  ]);
  await using screen = await render(card(), { router: false });
  const line = screen.getByRole("button", { name: /个子代理在跑/ });
  await expect.element(line).toHaveTextContent("2 个子代理在跑");
  const li = (line.element() as HTMLElement).closest("li")!;
  expect(li.dataset.pinnedPlanStepStatus).toBe("running");
  expect(document.querySelectorAll("[data-pinned-plan-subagents]")).toHaveLength(1);
});

it("shows no line without a running subagent", async () => {
  using _arranged = arrange([{ source: "subagent", status: "completed" }]);
  await using screen = await render(card(), { router: false });
  await expect.element(screen.getByText("把子代理数接进计划卡")).toBeVisible();
  expect(document.querySelector("[data-pinned-plan-subagents]")).toBeNull();
});

it("shows no line on a previous turn's card", async () => {
  using _arranged = arrange(running(3));
  await using previous = await render(card("previous"), { router: false });
  await expect.element(previous.getByText("上一轮的计划")).toBeVisible();
  // A previous card is collapsed by default; open it so the step list is on screen.
  await previous.getByRole("button", { name: /上一轮的计划/ }).click();
  expect(document.querySelector("[data-pinned-plan-subagents]")).toBeNull();
});

it("opens 后台任务 when the line is pressed", async () => {
  using _arranged = arrange(running(1));
  await using screen = await render(card(), { router: false });
  await screen.getByRole("button", { name: /个子代理在跑/ }).click();
  expect(
    selectThreadPanelVisibility(useRightPanelStore.getState().threadPanelVisibilityByThreadKey, ref)
      .popoverOpen,
  ).toBe(true);
  expect(useBackgroundTaskDetailStore.getState().takeReveal(scopedThreadKey(ref))).toBe(true);
});

it("marks done, running, and not started steps with different shapes", async () => {
  using _arranged = arrange(running(2));
  await using screen = await render(card(), { router: false });
  const marks = [...document.querySelectorAll("[data-pinned-plan-step-status]")].map((li) => {
    const mark = li.firstElementChild as HTMLElement;
    const style = getComputedStyle(mark);
    return {
      status: (li as HTMLElement).dataset.pinnedPlanStepStatus,
      size: mark.getBoundingClientRect().width,
      filled: style.backgroundColor !== "rgba(0, 0, 0, 0)",
      hollow: parseFloat(style.borderTopWidth) > 0,
      hasCheck: mark.querySelector("svg") !== null,
    };
  });
  expect(marks).toEqual([
    { status: "completed", size: 16, filled: true, hollow: false, hasCheck: true },
    { status: "running", size: 16, filled: true, hollow: false, hasCheck: false },
    { status: "pending", size: 16, filled: false, hollow: true, hasCheck: false },
  ]);
  await expect.element(screen.getByRole("region", { name: "当前计划" })).toBeVisible();
});
