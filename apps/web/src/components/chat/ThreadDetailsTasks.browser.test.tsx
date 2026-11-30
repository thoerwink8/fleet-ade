import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { useSyncExternalStore, type CSSProperties } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  version: 0,
  listeners: new Set<() => void>(),
  children: [] as unknown[],
  childrenError: null as unknown,
  shells: [] as unknown[],
  projects: [] as unknown[],
  providers: [] as unknown[],
  canOperateWorkflow: true,
  commandCalls: [] as Array<{ command: unknown; environmentId: string; input: unknown }>,
  commandResult: "failure" as "failure" | "success" | "pending",
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => state.canOperateWorkflow) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useProjects: (() => state.projects) as never,
  useQuietThreadShells: (() => state.shells) as never,
  // The detail pane is not open in these tests; it only needs the names to import.
  useThreadShell: (() => null) as never,
  useThreadStatus: (() => "empty") as never,
  useThreadVisibleTurnItems: (() => []) as never,
  useQuietThreadProjection: ((ref: unknown) => {
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.version,
    );
    return ref === null ? null : { projection: state.projection };
  }) as never,
}));

vi.mock(import("../../state/environments"), () => ({
  useEnvironmentProviders: (() => new Map([["environment", state.providers]])) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    // The live stream: null until the first row arrives, then the whole list.
    data: state.children.length > 0 ? state.children : null,
    dataUpdatedAt: 0,
    error: state.childrenError,
    failure: null,
    isPending: false,
    isSuccess: true,
  })) as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => {
    return (target: { environmentId: string; input: unknown }) => {
      state.commandCalls.push({ command, ...target });
      if (state.commandResult === "pending") {
        return new Promise(() => {});
      }
      if (state.commandResult === "success") {
        return Promise.resolve(AsyncResult.success(undefined));
      }
      return Promise.resolve(AsyncResult.failure(Cause.fail(new Error("这条命令还在写入。"))));
    };
  }) as never,
}));

import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { fakeTimers, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import { NARROW_TASK_SECTION_WIDTH } from "./threadDetailsTasks.logic";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const NOW = Date.parse("2026-11-28T08:00:00.000Z");
const MINUTE = 60_000;

function at(ms: number): DateTime.Utc {
  return DateTime.makeUnsafe(ms);
}

function subagent(
  patch: Partial<OrchestrationV2Subagent> & Pick<OrchestrationV2Subagent, "id" | "title">,
): OrchestrationV2Subagent {
  return {
    threadId,
    runId: "run-1",
    parentNodeId: NodeId.make("root"),
    origin: "provider_native",
    createdBy: "agent",
    nativeTaskRef: { strength: "strong", nativeId: `native-${patch.id}` },
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("provider"),
    providerThreadId: null,
    childThreadId: null,
    prompt: patch.title ?? "",
    model: null,
    result: null,
    status: "running",
    progress: undefined,
    startedAt: at(NOW - 10 * MINUTE),
    completedAt: null,
    updatedAt: at(NOW - MINUTE),
    ...patch,
  } as unknown as OrchestrationV2Subagent;
}

function setup(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  extra?: {
    readonly providerThreads?: ReadonlyArray<unknown>;
    readonly turnItems?: ReadonlyArray<unknown>;
    readonly children?: ReadonlyArray<unknown>;
    readonly shells?: ReadonlyArray<unknown>;
    readonly projects?: ReadonlyArray<unknown>;
    readonly providers?: ReadonlyArray<unknown>;
    readonly providerInstanceId?: string;
    readonly canOperateWorkflow?: boolean;
  },
) {
  state.commandCalls = [];
  state.commandResult = "failure";
  state.canOperateWorkflow = extra?.canOperateWorkflow ?? true;
  state.children = [...(extra?.children ?? [])];
  state.childrenError = null;
  state.shells = [...(extra?.shells ?? [])];
  state.projects = [...(extra?.projects ?? [])];
  state.providers = [...(extra?.providers ?? [])];
  const projection = makeThreadProjectionFixture();
  state.projection = {
    ...projection,
    thread: {
      ...projection.thread,
      id: threadId,
      ...(extra?.providerInstanceId !== undefined
        ? { providerInstanceId: extra.providerInstanceId }
        : {}),
    },
    // A completed run: the roster only derives once the turn that spawned it has settled.
    runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
    subagents: [...subagents],
    providerThreads: [...(extra?.providerThreads ?? [])],
    turnItems: [...(extra?.turnItems ?? [])],
  };
  state.version += 1;
  for (const listener of state.listeners) listener();
}

function Section(props?: { readonly anchorWidth?: number; readonly width?: number }) {
  return (
    <ToastProvider timeout={0}>
      <div
        data-background-task-card
        style={
          props?.width !== undefined
            ? { width: props.width }
            : props?.anchorWidth === undefined
              ? undefined
              : ({
                  "--anchor-width": `${props.anchorWidth}px`,
                  width:
                    "min(calc(var(--thread-details-panel-width) + 16px), calc(var(--anchor-width) - 8px))",
                } as CSSProperties)
        }
      >
        <ThreadDetailsTasks environmentId={environmentId} threadId={threadId} />
      </div>
    </ToastProvider>
  );
}

it("keeps a single-line row at 32px and a progress row at 52px with 14px title and notes", async () => {
  setup([
    subagent({ id: NodeId.make("one"), title: "盘点子会话数据" }),
    subagent({ id: NodeId.make("two"), title: "复审 PR", progress: "在改 login.ts" }),
    subagent({
      id: NodeId.make("done"),
      title: "修好了登录",
      status: "completed",
      completedAt: at(NOW - MINUTE),
    }),
  ]);
  await using screen = await render(<Section />);

  // A session with no child sessions keeps the plain title, not zero counts.
  expect(screen.container.querySelector("#thread-details-tasks-heading")?.textContent).toBe(
    "后台任务",
  );
  const rows = screen.container.querySelectorAll("[data-background-task]");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.getBoundingClientRect().height).toBe(32);
  expect(rows[1]!.getBoundingClientRect().height).toBe(52);

  const title = rows[0]!.querySelector(".t .x");
  expect(title).not.toBeNull();
  expect(getComputedStyle(title!).fontSize).toBe("14px");
  expect(getComputedStyle(title!).whiteSpace).toBe("nowrap");

  // Running rows hide the redundant 运行中 status text; the static green dot stays.
  expect(rows[0]!.textContent).not.toContain("运行中");
  expect(rows[0]!.querySelector(".fa-dot--running")).not.toBeNull();

  const completedToggle = screen.getByRole("button", { name: /已完成 1/ }).element();
  expect(getComputedStyle(completedToggle).fontSize).toBe("14px");
});

it("shows no stop button on commands or Codex native subagents and uses session avatar for commands", async () => {
  setup(
    [
      subagent({
        id: NodeId.make("codex-native"),
        title: "Codex 子代理",
        driver: "codex" as never,
      }),
    ],
    {
      providerThreads: [
        {
          id: "provider-thread-1",
          driver: "claudeAgent",
          providerInstanceId: "claude",
          pendingBackgroundTasks: [
            {
              taskId: "task-1",
              kind: "command",
              description: "sleep 300",
              status: "running",
              startedAt: at(NOW - 8 * MINUTE),
              itemId: "item-1",
            },
          ],
        },
      ],
      providers: [
        {
          instanceId: "devReplay",
          driver: "acpRegistry",
          displayName: "Replay (dev)",
        },
      ],
      providerInstanceId: "devReplay",
    },
  );
  await using screen = await render(<Section />);

  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(2);
  expect(screen.container.querySelectorAll(".fa-icon-btn")).toHaveLength(0);

  const commandRow = rows.find((entry) => entry.textContent?.includes("sleep 300"));
  expect(commandRow).toBeDefined();
  // The session agent's own initial, the same letter the sidebar draws for "Replay (dev)";
  // never the command title's initial ("S") or the driver's.
  expect(commandRow!.querySelector(".fa-agent")?.textContent).toBe("R");
});

it("falls back to the driver display name when the session instance is not listed", async () => {
  setup([], {
    providerThreads: [
      {
        id: "provider-thread-1",
        driver: "claudeAgent",
        providerInstanceId: "claude",
        pendingBackgroundTasks: [
          {
            taskId: "task-1",
            kind: "command",
            description: "sleep 300",
            status: "running",
            startedAt: at(NOW - 8 * MINUTE),
            itemId: "item-1",
          },
        ],
      },
    ],
  });
  await using screen = await render(<Section />);

  const commandRow = screen.container.querySelector("[data-background-task]");
  expect(commandRow?.querySelector(".fa-agent")?.textContent).toBe("C");
});

it("dispatches a stop for the row's subagent and rolls back with the reason on failure", async () => {
  setup([subagent({ id: NodeId.make("agent-1"), title: "复审 PR" })]);
  await using screen = await render(<Section />);

  await screen.getByRole("button", { name: "停止 复审 PR" }).click();

  expect(state.commandCalls).toHaveLength(1);
  expect(state.commandCalls[0]).toEqual({
    command: threadEnvironment.interruptTurn,
    environmentId: "environment",
    input: { threadId: "thread", subagentId: "agent-1" },
  });
  await expect.element(page.getByText("无法停止后台任务")).toBeVisible();
  await expect.element(page.getByText("这条命令还在写入。")).toBeVisible();
  const row = screen.container.querySelector("[data-background-task]");
  expect(row?.textContent).not.toContain("正在停止");
});

it("dispatches stopWorkflow for workflow subagents", async () => {
  setup([
    subagent({
      id: NodeId.make("wf-1"),
      title: "并行核验流",
      workflow: { name: "并行核验流", phases: [], agents: [] } as never,
    }),
  ]);
  await using screen = await render(<Section />);

  await screen.getByRole("button", { name: "停止 并行核验流" }).click();
  expect(state.commandCalls).toEqual([
    {
      command: orchestrationEnvironment.stopWorkflow,
      environmentId: "environment",
      input: { threadId: "thread", subagentId: "wf-1" },
    },
  ]);
});

it("stops a child session on its own computer from the row, once, and offers nothing on finished or unreachable rows", async () => {
  const other = EnvironmentId.make("other-computer");
  setup([], {
    children: [
      child("c-local", { phase: "在做", title: "整理发票脚本" }),
      child("c-remote", {
        phase: "在做",
        title: "检查日志轮转",
        repo: "example/api",
        environmentId: other,
        environmentLabel: "dev-a",
      }),
      child("c-done", { phase: "做完", conclusion: "已合并", title: "改文案" }),
      child("c-failed", { phase: "卡住", reason: "失败", title: "迁移" }),
      child("c-cancelled", { phase: "做完", conclusion: "已取消", title: "试一试" }),
      child("c-down", {
        phase: "卡住",
        reason: "执行环境连不上",
        stale: true,
        environmentId: other,
        title: "连不上的",
      }),
    ],
  });
  state.commandResult = "pending";
  await using screen = await render(<Section />);

  // Only the two live rows with a reachable computer carry a stop control.
  expect(screen.container.querySelectorAll("button[aria-label^='停止 ']")).toHaveLength(2);

  const stopLocal = screen.getByRole("button", { name: "停止 整理发票脚本" });
  const localButton = stopLocal.element() as HTMLButtonElement;
  await stopLocal.click();
  // The label turns to 正在停止 and the control is disabled: a second press sends nothing.
  expect(localButton.disabled).toBe(true);
  localButton.click();
  await screen.getByRole("button", { name: "停止 检查日志轮转" }).click();

  // One call per row, each to the computer the session runs on, without a subagent id.
  expect(state.commandCalls).toEqual([
    {
      command: threadEnvironment.interruptTurn,
      environmentId: "environment",
      input: { threadId: "c-local" },
    },
    {
      command: threadEnvironment.interruptTurn,
      environmentId: "other-computer",
      input: { threadId: "c-remote" },
    },
  ]);
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows.find((row) => row.textContent?.includes("整理发票脚本"))?.textContent).toContain(
    "正在停止",
  );
});

it("greys the stop control and names the missing write permission, without sending anything", async () => {
  setup([], {
    children: [child("c-local", { phase: "在做", title: "整理发票脚本" })],
    canOperateWorkflow: false,
  });
  await using screen = await render(<Section />);

  const stop = screen.getByRole("button", { name: /^停止 整理发票脚本/ });
  const element = stop.element() as HTMLButtonElement;
  expect(element.disabled).toBe(true);
  expect(element.getAttribute("aria-label")).toContain("没有写权限");
  element.click();
  expect(state.commandCalls).toHaveLength(0);
  // The reason also shows on hover, from the wrapper around the disabled control.
  await page.getByRole("button", { name: /^停止 整理发票脚本/ }).hover({ force: true });
  await expect.element(page.getByText("没有写权限，不能停止它")).toBeVisible();
});

it("stops from the keyboard without opening the row, and Enter on the row still opens it", async () => {
  setup([], { children: [child("c-local", { phase: "在做", title: "整理发票脚本" })] });
  state.commandResult = "success";
  await using screen = await render(<Section />);
  const row = screen.container.querySelector<HTMLElement>("[data-background-task]")!;

  (screen.getByRole("button", { name: "停止 整理发票脚本" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(state.commandCalls).toHaveLength(1);
  expect(row.getAttribute("aria-expanded")).toBe("false");

  row.focus();
  await userEvent.keyboard("{Enter}");
  expect(state.commandCalls).toHaveLength(1);
  expect(row.getAttribute("aria-expanded")).toBe("true");
});

it("keeps 正在停止 across multiple rows until each row leaves active status", async () => {
  setup([
    subagent({ id: NodeId.make("agent-1"), title: "复审 PR" }),
    subagent({ id: NodeId.make("agent-2"), title: "跑集成测试" }),
  ]);
  state.commandResult = "success";
  await using screen = await render(<Section />);

  await screen.getByRole("button", { name: "停止 复审 PR" }).click();
  await screen.getByRole("button", { name: "停止 跑集成测试" }).click();

  const rows = screen.container.querySelectorAll("[data-background-task]");
  expect(rows[0]?.textContent).toContain("正在停止");
  expect(rows[1]?.textContent).toContain("正在停止");
  expect(screen.container.querySelectorAll("button[aria-label='正在停止']")).toHaveLength(2);

  // Once the projection moves agent-1 out of active status, it leaves the active list cleanly.
  setup([
    subagent({
      id: NodeId.make("agent-1"),
      title: "复审 PR",
      status: "cancelled",
      completedAt: at(NOW),
    }),
    subagent({ id: NodeId.make("agent-2"), title: "跑集成测试" }),
  ]);

  await vi.waitFor(() => {
    const activeRows = screen.container.querySelectorAll("[data-background-task]");
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]?.textContent).toContain("跑集成测试");
    expect(activeRows[0]?.textContent).toContain("正在停止");
  });
});

it("clears 正在停止 once the row leaves active status so a reused id starts clean", async () => {
  setup([subagent({ id: NodeId.make("agent-1"), title: "复审 PR" })]);
  state.commandResult = "success";
  await using screen = await render(<Section />);

  await screen.getByRole("button", { name: "停止 复审 PR" }).click();
  expect(screen.container.querySelector("[data-background-task]")?.textContent).toContain(
    "正在停止",
  );

  // The stop lands: the row folds into 已完成 and its stop marker is dropped.
  setup([
    subagent({
      id: NodeId.make("agent-1"),
      title: "复审 PR",
      status: "cancelled",
      completedAt: at(NOW),
    }),
  ]);
  await vi.waitFor(() => {
    expect(screen.container.querySelectorAll("[data-background-task]")).toHaveLength(0);
  });

  // The same id becomes active again: no inherited 正在停止, and its stop button works.
  setup([subagent({ id: NodeId.make("agent-1"), title: "复审 PR" })]);
  await vi.waitFor(() => {
    expect(screen.container.querySelector("[data-background-task]")?.textContent).not.toContain(
      "正在停止",
    );
  });
  const stop = screen.getByRole("button", { name: "停止 复审 PR" }).element();
  expect(stop).not.toBeDisabled();
});

it("keeps six Chinese characters plus the ellipsis of title at real widths", async () => {
  setup([
    subagent({
      id: NodeId.make("long-1"),
      title: "长标题至少要露六个汉字才行",
    }),
    subagent({
      id: NodeId.make("long-2"),
      title: "正在等待批准的长标题也不能被挤没",
      status: "waiting",
    }),
  ]);

  const assertRowsFit = (container: HTMLElement) => {
    const card = container.querySelector("[data-background-task-card]")!;
    const cardBounds = card.getBoundingClientRect();
    // Same formula as the panel Popover positioner: min(280 + 16, anchor width - 8).
    expect(cardBounds.width).toBe(208);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    const rows = [...container.querySelectorAll("[data-background-task]")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // Six 14px Chinese characters (84px) plus the ellipsis.
      expect(getComputedStyle(row.querySelector(".t")!).minWidth).toBe("98px");
      const titleEl = row.querySelector(".t .x")!;
      expect(titleEl.getBoundingClientRect().width).toBeGreaterThanOrEqual(98);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      const elapsed = row.querySelector(".tm")!;
      const elapsedBounds = elapsed.getBoundingClientRect();
      expect(elapsedBounds.left).toBeGreaterThanOrEqual(cardBounds.left);
      expect(elapsedBounds.right).toBeLessThanOrEqual(cardBounds.right);
    }
  };

  try {
    for (const [width, height] of [
      [1024, 768],
      [390, 844],
    ] as const) {
      await page.viewport(width, height);
      // The real overview trigger is 216px wide, producing a 208px popup card.
      await using screen = await render(<Section anchorWidth={216} />);
      assertRowsFit(screen.container as HTMLElement);
      const rows = [...screen.container.querySelectorAll("[data-background-task]")];
      const heading = screen.container.querySelector("#thread-details-tasks-heading")!;
      expect(heading.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      expect(rows[1]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    }
  } finally {
    await page.viewport(1440, 900);
  }
});

it("caps the active list height past six rows while keeping heading and first three rows in the fold", async () => {
  setup(
    Array.from({ length: 7 }, (_, index) =>
      subagent({ id: NodeId.make(`agent-${index}`), title: `任务 ${index}` }),
    ),
  );
  await using screen = await render(<Section />);

  const list = screen.container.querySelector("[data-background-task-list]");
  expect(list).not.toBeNull();
  expect(list!.classList.contains("is-scrollable")).toBe(true);
  expect(getComputedStyle(list!).maxHeight).toBe("192px");
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(7);

  const heading = screen.container.querySelector("#thread-details-tasks-heading")!;
  const listRect = list!.getBoundingClientRect();
  expect(heading.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
  for (const row of rows.slice(0, 3)) {
    expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(listRect.bottom);
  }
});

it("fits all rows inside the section when six or fewer are running", async () => {
  setup(
    Array.from({ length: 6 }, (_, index) =>
      subagent({ id: NodeId.make(`agent-${index}`), title: `任务 ${index}` }),
    ),
  );
  await using screen = await render(<Section />);

  const list = screen.container.querySelector("[data-background-task-list]");
  expect(list!.classList.contains("is-scrollable")).toBe(false);
});

it("keeps failed rows visible, matches 已完成 N to expanded rows, and marks only error words red", async () => {
  setup([
    subagent({ id: NodeId.make("agent-live"), title: "还在跑" }),
    ...Array.from({ length: 22 }, (_, index) =>
      subagent({
        id: NodeId.make(`agent-done-${index}`),
        title: `完成任务 ${index}`,
        status: "completed",
        completedAt: at(NOW - (index + 2) * MINUTE),
      }),
    ),
    subagent({
      id: NodeId.make("agent-failed"),
      title: "没修好的构建",
      status: "failed",
      result: "找不到模块",
      completedAt: at(NOW - MINUTE),
    }),
  ]);
  await using screen = await render(<Section />);

  // Active + failed are both visible before expanding completed work.
  const initialRows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(initialRows).toHaveLength(2);
  const failedRow = initialRows.find((row) => row.textContent?.includes("没修好的构建"));
  expect(failedRow?.textContent).toContain("出错了");
  expect(failedRow?.querySelector(".sub .bad")?.textContent).toBe("找不到模块");

  // Completed count matches the capped 20 expanded rows (not 22).
  const toggle = screen.getByRole("button", { name: "已完成 20" });
  await expect.element(toggle).toBeVisible();
  await toggle.click();
  expect(screen.container.querySelectorAll("[data-background-task]")).toHaveLength(22);
});

it("shows the 14/20 empty state when nothing runs and nothing finished", async () => {
  setup([]);
  await using screen = await render(<Section />);

  const empty = page.getByText("没有后台任务");
  await expect.element(empty).toBeVisible();
  const style = getComputedStyle(empty.element());
  expect(style.fontSize).toBe("14px");
  expect(style.lineHeight).toBe("20px");
  expect(screen.container.querySelector("[data-thread-details-tasks]")).not.toBeNull();
});

function child(
  id: string,
  patch: Partial<Record<string, unknown>> & { readonly phase: string },
): unknown {
  return {
    threadId: ThreadId.make(id),
    parentThreadId: threadId,
    revision: 1,
    reason: "在跑",
    conclusion: null,
    needsYou: false,
    activity: "在改 login.ts",
    goalSummary: "",
    grandchildCount: 0,
    grandchildNote: null,
    createdAtMs: NOW - 12 * MINUTE,
    updatedAt: new Date(NOW).toISOString(),
    title: id,
    ...patch,
  };
}

it("writes the counts in the heading and two lines per child row for a commander session", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  setup([], {
    children: [
      child("c-run", { phase: "在做", title: "修登录", grandchildCount: 3 }),
      child("c-silent", {
        phase: "卡住",
        reason: "没动静",
        title: "跑测试",
        updatedAt: new Date(NOW - 4 * MINUTE).toISOString(),
      }),
      child("c-ask", {
        phase: "卡住",
        reason: "等你批准：rm -rf dist",
        needsYou: true,
        title: "清缓存",
        activity: "等你批准：rm -rf dist",
      }),
      child("c-done", { phase: "做完", reason: "已合并", conclusion: "已合并", title: "改文案" }),
    ],
  });
  await using screen = await render(<Section />);

  const heading = screen.container.querySelector("#thread-details-tasks-heading");
  expect(heading?.textContent).toBe("2 运行中 · 1 等你处理");
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(3);
  const byTitle = (title: string) => rows.find((row) => row.textContent?.includes(title))!;
  expect(byTitle("修登录").querySelector(".sub")?.textContent).toContain("它还派了 3 个");
  expect(byTitle("修登录").querySelector(".tm")?.textContent).toBe("12 分钟");
  expect(byTitle("跑测试").querySelector(".sub")?.textContent).toContain("已 7 分钟无输出");
  expect(byTitle("清缓存").querySelector(".sub")?.textContent).toBe("等你批准：rm -rf dist");
  for (const row of rows) {
    expect(row.getBoundingClientRect().height).toBe(52);
    expect(row.textContent).not.toMatch(/在做|卡住|做完|要你看/);
  }
  // Only one repo (none here): no filter.
  expect(screen.container.querySelector("[data-background-task-repo-filter]")).toBeNull();
});

it("shows the repo filter from two repos and names repo and computer on remote rows", async () => {
  setup([], {
    children: [
      child("r-web", {
        phase: "在做",
        title: "改页面",
        repo: "example/web",
        environmentLabel: "dev-a",
      }),
      child("r-api", { phase: "在做", title: "改接口", repo: "example/api" }),
    ],
  });
  await using screen = await render(<Section />);

  const filter = screen.container.querySelector("[data-background-task-repo-filter]");
  expect(filter).not.toBeNull();
  expect(screen.container.querySelector("[data-background-task] .sub")?.textContent).toContain(
    "example/web · dev-a",
  );
  await page.getByRole("button", { name: "example/api" }).click();
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toContain("改接口");
});

it("makes one row per session when the subagent and its summary both exist, and counts needsYou once", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  const localChild = ThreadId.make("child-local");
  const remoteChild = ThreadId.make("remote-t");
  setup(
    [
      subagent({
        id: NodeId.make("local"),
        title: "清缓存",
        status: "waiting",
        origin: "app_owned",
        childThreadId: localChild,
      } as never),
      subagent({
        id: NodeId.make("remote"),
        title: "改接口",
        origin: "app_owned",
        childThreadId: null,
        remoteChild: { environmentId, threadId: remoteChild, label: "dev-a" },
      } as never),
    ],
    {
      children: [
        child("child-local", {
          phase: "卡住",
          reason: "等你批准：rm -rf dist",
          needsYou: true,
          activity: "等你批准：rm -rf dist",
          grandchildCount: 2,
          title: "清缓存",
        }),
        child("remote-t", {
          phase: "在做",
          title: "改接口",
          repo: "example/api",
          environmentLabel: "dev-a",
          activity: "在改 api.ts",
        }),
      ],
    },
  );
  await using screen = await render(<Section />);

  expect(screen.container.querySelector("#thread-details-tasks-heading")?.textContent).toBe(
    "1 运行中 · 1 等你处理",
  );
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(2);
  const local = rows.find((row) => row.textContent?.includes("清缓存"))!;
  expect(local.querySelector(".sub")?.textContent).toBe("等你批准：rm -rf dist · 它还派了 2 个");
  expect(local.textContent).not.toContain("等空位");
  const remote = rows.find((row) => row.textContent?.includes("改接口"))!;
  expect(remote.querySelector(".sub")?.textContent).toBe("example/api · dev-a · 在改 api.ts");
});

it("filters by repo without hiding local rows, and keeps the heading counts unfiltered", async () => {
  setup([subagent({ id: NodeId.make("mine"), title: "本机子代理" })], {
    children: [
      child("r-web", {
        phase: "在做",
        title: "改页面",
        repo: "example/web",
        environmentLabel: "dev-a",
      }),
      child("r-api", {
        phase: "卡住",
        reason: "等你批准：rm x",
        needsYou: true,
        title: "改接口",
        repo: "example/api",
        environmentLabel: "dev-a",
      }),
    ],
  });
  await using screen = await render(<Section />);

  const heading = () =>
    screen.container.querySelector("#thread-details-tasks-heading")?.textContent;
  expect(heading()).toBe("2 运行中 · 1 等你处理");
  await page.getByRole("button", { name: "example/api" }).click();
  const titles = [...screen.container.querySelectorAll("[data-background-task]")].map(
    (row) => row.querySelector(".t .x")?.textContent,
  );
  expect(titles.toSorted()).toEqual(["改接口", "本机子代理"].toSorted());
  expect(heading()).toBe("2 运行中 · 1 等你处理");
});

it("counts local repos for the filter from each child's project", async () => {
  const project = (id: string, title: string, owner: string, name: string) => ({
    environmentId,
    id,
    title,
    repositoryIdentity: { owner, name },
  });
  const shell = (id: string, projectId: string) => ({ environmentId, id, projectId });
  setup([], {
    projects: [
      project("p-web", "web", "example", "web"),
      project("p-api", "api", "example", "api"),
      project("p-main", "fleet-ade", "example", "fleet-ade"),
    ],
    shells: [shell("thread", "p-main"), shell("l-web", "p-web"), shell("l-api", "p-api")],
    children: [
      child("l-web", { phase: "在做", title: "本机改页面" }),
      child("l-api", { phase: "在做", title: "本机改接口" }),
    ],
  });
  await using screen = await render(<Section />);

  expect(screen.container.querySelector("[data-background-task-repo-filter]")).not.toBeNull();
  await page.getByRole("button", { name: "example/web" }).click();
  const rows = [...screen.container.querySelectorAll("[data-background-task]")];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toContain("本机改页面");
});

it("names a local child by its thread's title when the summary row has none, and leaves another computer's untitled", async () => {
  setup([], {
    shells: [{ environmentId, id: "l-title", projectId: "p", title: "整理发票脚本" }],
    children: [
      child("l-title", { phase: "在做", title: undefined }),
      child("r-title", {
        phase: "在做",
        title: undefined,
        environmentId: EnvironmentId.make("other-computer"),
        environmentLabel: "dev-a",
      }),
    ],
  });
  await using screen = await render(<Section />);

  const names = [...screen.container.querySelectorAll("[data-background-task]")].map((row) =>
    row.getAttribute("aria-label"),
  );
  expect(names).toEqual(["整理发票脚本", "后台任务"]);
});

/** Hands the section a new list as the subscription would, then lets it re-render. */
function pushChildren(next: ReadonlyArray<unknown>) {
  state.children = [...next];
  state.version += 1;
  for (const listener of state.listeners) listener();
}

it("re-renders when the subscribed list changes: a changed row updates and a missing row goes", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  setup([], { children: [child("s-1", { phase: "在做", title: "修登录" })] });
  await using screen = await render(<Section />);
  const heading = () =>
    screen.container.querySelector("#thread-details-tasks-heading")?.textContent;
  expect(heading()).toBe("1 运行中 · 0 等你处理");

  pushChildren([
    child("s-1", {
      phase: "卡住",
      reason: "等你批准：rm -rf dist",
      needsYou: true,
      activity: "等你批准：rm -rf dist",
      title: "修登录",
      revision: 2,
    }),
  ]);
  await expect.element(page.getByText("等你批准：rm -rf dist")).toBeVisible();
  expect(heading()).toBe("0 运行中 · 1 等你处理");

  pushChildren([child("s-2", { phase: "在做", title: "写测试" })]);
  await expect.element(page.getByText("写测试")).toBeVisible();
  expect(screen.container.textContent).not.toContain("修登录");
  expect(heading()).toBe("1 运行中 · 0 等你处理");
});

it("keeps 正在停止 on a row the repo filter hides and shows again", async () => {
  setup([subagent({ id: NodeId.make("mine"), title: "本机子代理", status: "running" })], {
    projects: [
      {
        environmentId,
        id: "p-main",
        title: "fleet-ade",
        repositoryIdentity: { owner: "example", name: "fleet-ade" },
      },
    ],
    shells: [{ environmentId, id: "thread", projectId: "p-main" }],
    children: [
      child("r-web", {
        phase: "在做",
        title: "改页面",
        repo: "example/web",
        environmentLabel: "dev-a",
      }),
      child("r-api", {
        phase: "在做",
        title: "改接口",
        repo: "example/api",
        environmentLabel: "dev-a",
      }),
    ],
  });
  state.commandResult = "pending";
  await using screen = await render(<Section />);
  await page.getByRole("button", { name: "停止 本机子代理" }).click();
  await expect.element(page.getByRole("button", { name: "正在停止" })).toBeVisible();

  // The repo filter hides the session's own row (example/fleet-ade) and shows it again.
  await page.getByRole("button", { name: "example/api" }).click();
  expect(screen.container.querySelectorAll("[data-background-task]")).toHaveLength(1);
  await page.getByRole("button", { name: "example/api" }).click();
  expect(screen.container.querySelectorAll('button[aria-label="正在停止"]')).toHaveLength(1);
  expect(screen.container.querySelectorAll('button[aria-label="停止 本机子代理"]')).toHaveLength(0);
});

it("offers no repo filter for one repo written the same way on both sides", async () => {
  const identity = { owner: "example", name: "fleet-ade" };
  setup([], {
    projects: [{ environmentId, id: "p-main", title: "fleet-ade", repositoryIdentity: identity }],
    shells: [{ environmentId, id: "thread", projectId: "p-main" }],
    children: [
      child("local-1", { phase: "在做", title: "本机活" }),
      child("remote-1", {
        phase: "在做",
        title: "跨机活",
        repo: "example/fleet-ade",
        environmentLabel: "dev-a",
      }),
    ],
  });
  await using screen = await render(<Section />);
  expect(screen.container.querySelector("[data-background-task-repo-filter]")).toBeNull();
});

it("writes a wait once: the status word and the place, not the same words again", async () => {
  setup([], {
    children: [
      child("w-1", {
        phase: "卡住",
        reason: "等你确认",
        needsYou: true,
        activity: "等你确认",
        title: "问一下",
        repo: "example/api",
        environmentLabel: "dev-a",
      }),
    ],
  });
  await using screen = await render(<Section />);
  expect(screen.container.querySelector("[data-background-task] .sub")?.textContent).toBe(
    "等你批准 · example/api · dev-a",
  );
});

it("says the child sessions could not be read when the subscription ended with an error", async () => {
  setup([], { children: [] });
  state.childrenError = "stream failed";
  await using _screen = await render(<Section />);
  await expect.element(page.getByText("无法读取子会话")).toBeVisible();
});

it("does not say it while the subscription has no error", async () => {
  setup([], { children: [child("ok-1", { phase: "在做", title: "正常" })] });
  await using screen = await render(<Section />);
  expect(screen.container.textContent).not.toContain("无法读取子会话");
});

/** The rectangle the text of `element` takes, not its box. */
function textRect(element: Element): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

/** The status dot with its 2px ring, which is what paints over a neighbour. */
function dotWithRing(row: Element): DOMRect {
  const dot = row.querySelector(".fa-agent > .fa-dot")!.getBoundingClientRect();
  return new DOMRect(dot.x - 2, dot.y - 2, dot.width + 4, dot.height + 4);
}

/** Touching counts: a dot that sits right against a letter is already over it. */
function intersects(a: DOMRect, b: DOMRect): boolean {
  return a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
}

const AGENT = { provider: "Grok", model: "Grok 4" };

it("sets a row three lines high under 240px and two lines at 240px and up, at the same threshold the code names", async () => {
  expect(NARROW_TASK_SECTION_WIDTH).toBe(240);
  setup([subagent({ id: NodeId.make("bad"), title: "跑回归测试", status: "failed" })], {
    children: [
      child("c-run", {
        phase: "在做",
        title: "修登录",
        activity: "在改 login.ts",
        agent: AGENT,
      }),
    ],
  });
  for (const [width, narrow] of [
    [208, true],
    [239, true],
    [240, false],
    [280, false],
  ] as const) {
    await using screen = await render(<Section width={width} />);
    const section = screen.container.querySelector("[data-thread-details-tasks]")!;
    await vi.waitFor(() => expect(section.hasAttribute("data-narrow")).toBe(narrow));
    for (const row of screen.container.querySelectorAll("[data-background-task]")) {
      const title = row.querySelector(".t")!.getBoundingClientRect();
      const meta = row.querySelector(".end")!.getBoundingClientRect();
      const sub = row.querySelector(".sub")?.getBoundingClientRect();
      if (narrow) {
        // The title has its line alone; the agent, time and status share the next; the rest follows.
        expect(meta.top, `${width}`).toBeGreaterThanOrEqual(title.bottom);
        if (sub !== undefined) expect(sub.top).toBeGreaterThanOrEqual(meta.bottom);
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      } else {
        // Title, agent and time share the first line.
        expect(Math.abs(meta.top + meta.height / 2 - (title.top + title.height / 2))).toBeLessThan(
          12,
        );
        expect(row.querySelector(".end .st")).toBeNull();
      }
    }
    // The failed row's word sits beside its agent and time only when narrow.
    const failed = screen.container.querySelector("[data-background-task-status='failed']")!;
    expect(failed.querySelector(".end .st")?.textContent ?? null).toBe(narrow ? "出错了" : null);
    expect(failed.textContent).toContain("出错了");
  }
});

it("keeps the agent badge's status dot off the elapsed time and the line below, at each width and in both colour schemes", async () => {
  setup([], {
    children: [
      child("c-run", {
        phase: "在做",
        title: "修登录",
        activity: "在改 login.ts",
        agent: AGENT,
      }),
      child("c-stopped", {
        phase: "做完",
        reason: "已取消",
        conclusion: "已取消",
        title: "跑测试",
        agent: AGENT,
      }),
    ],
  });
  try {
    // The 280px card, the 208px section of a narrow popover, and the drawer's rows on a phone and
    // on a tablet.
    for (const width of [208, 280, 360, 400]) {
      for (const scheme of ["light", "dark"]) {
        document.documentElement.classList.toggle("dark", scheme === "dark");
        await using screen = await render(<Section width={width} />);
        const open = screen.container.querySelector<HTMLElement>("[data-completed-count]");
        open?.click();
        await vi.waitFor(() =>
          expect(screen.container.querySelectorAll("[data-background-task]").length).toBe(2),
        );
        for (const row of screen.container.querySelectorAll("[data-background-task]")) {
          const dot = dotWithRing(row);
          const label = `${width} ${scheme} ${row.getAttribute("aria-label")}`;
          const elapsed = row.querySelector(".tm");
          if (elapsed !== null) expect(intersects(dot, textRect(elapsed)), label).toBe(false);
          const sub = row.querySelector(".sub");
          if (sub !== null) expect(intersects(dot, textRect(sub)), label).toBe(false);
          expect(intersects(dot, textRect(row.querySelector(".t .x")!)), label).toBe(false);
        }
      }
    }
  } finally {
    document.documentElement.classList.remove("dark");
  }
});
