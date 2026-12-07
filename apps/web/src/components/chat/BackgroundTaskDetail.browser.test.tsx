import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  children: [] as unknown[],
  detail: null as unknown,
  detailPending: false,
  detailRefreshes: 0,
  items: [] as unknown[],
  threadStatus: "live" as string,
  shell: null as unknown,
  canOperate: true,
  canRefresh: true,
  refreshCalls: [] as Array<{ environmentId: string; input: unknown }>,
  refreshResults: [] as Array<
    { kind: "detail"; detail: unknown; gate?: Promise<void> } | { kind: "error"; error: unknown }
  >,
  subscribed: new Set<string>(),
  subscribeListeners: new Set<() => void>(),
  commandCalls: [] as Array<{ environmentId: string; input: unknown }>,
  commandResult: "success" as "success" | "failure" | "interrupted",
  detailEnvironments: [] as string[],
}));

const refreshCommand = vi.hoisted(() => ({ permissionAtom: () => "refresh-permission" }));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: unknown) =>
    atom === "refresh-permission" ? state.canRefresh : true) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useProjects: (() => []) as never,
  useQuietThreadShells: (() => []) as never,
  useQuietThreadProjection: (() => ({ projection: state.projection })) as never,
  useThreadShell: (() => state.shell) as never,
  useThreadStatus: (() => state.threadStatus) as never,
  // A full-text subscription: the thread counts as subscribed while a mounted reader holds it.
  useThreadVisibleTurnItems: ((ref: { threadId: string } | null) => {
    useSyncExternalStore(
      (listener) => {
        if (ref !== null) state.subscribed.add(ref.threadId);
        state.subscribeListeners.add(listener);
        return () => {
          if (ref !== null) state.subscribed.delete(ref.threadId);
          state.subscribeListeners.delete(listener);
        };
      },
      () => 0,
    );
    return ref === null ? [] : state.items;
  }) as never,
}));

vi.mock(import("../../state/environments"), () => ({
  useEnvironmentProviders: (() => new Map()) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const real = await original();
  return {
    ...real,
    orchestrationEnvironment: {
      ...real.orchestrationEnvironment,
      stopWorkflow: { permissionAtom: () => "permission" },
      refreshChildSummary: refreshCommand,
      v2: { commandChildrenLive: () => "children" },
      commandChildDetail: (target: { environmentId: string }) => {
        state.detailEnvironments.push(target.environmentId);
        return "detail";
      },
    } as never,
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: string | null) => {
    if (atom === "children") {
      return {
        data: state.children.length > 0 ? state.children : null,
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
        refresh: () => {},
      };
    }
    return {
      data: atom === "detail" ? state.detail : null,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: state.detailPending,
      isSuccess: atom === "detail" && !state.detailPending,
      refresh: () => {
        state.detailRefreshes += 1;
      },
    };
  }) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.canOperate) as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => () => Promise.resolve(AsyncResult.success(undefined))) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: ((command: unknown) =>
    async (target: { environmentId: string; input: unknown }) => {
      if (command === refreshCommand) {
        state.refreshCalls.push(target);
        const next = state.refreshResults.shift();
        if (next === undefined) return AsyncResult.success(null);
        if (next.kind === "error") return AsyncResult.failure(Cause.fail(next.error));
        await next.gate;
        return AsyncResult.success(next.detail);
      }
      state.commandCalls.push(target);
      if (state.commandResult === "failure") {
        return Promise.resolve(AsyncResult.failure(Cause.fail(new Error("服务端拒绝"))));
      }
      if (state.commandResult === "interrupted") {
        return Promise.resolve(AsyncResult.failure(Cause.interrupt()));
      }
      return Promise.resolve(AsyncResult.success(undefined));
    }) as never,
}));

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useRightPanelStore, selectThreadRightPanelState } from "../../rightPanelStore";
import { fakeTimers, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import { ThreadDetailsOverlayFrame } from "./ThreadDetailsOverlay";
import { resolveDetailColumnLayout } from "./backgroundTaskDetail.logic";
import { useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const NOW = Date.parse("2026-11-28T08:00:00.000Z");
const MINUTE = 60_000;
const at = (ms: number) => DateTime.makeUnsafe(ms);

function subagent(patch: Partial<OrchestrationV2Subagent> & Pick<OrchestrationV2Subagent, "id">) {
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
    prompt: "盘点子会话",
    title: "Claude 子代理",
    model: "claude-haiku-4-5",
    result: null,
    status: "running",
    startedAt: at(NOW - 12 * MINUTE),
    completedAt: null,
    updatedAt: at(NOW - MINUTE),
    ...patch,
  } as unknown as OrchestrationV2Subagent;
}

const LONG_PROMPT = Array.from(
  { length: 9 },
  (_, index) => `第 ${index + 1} 步：读代码并改对应文件。`,
).join("\n");

const childRow = {
  threadId: "child-a",
  parentThreadId: "thread",
  revision: 3,
  title: "改登录页",
  phase: "在做",
  reason: "在跑",
  conclusion: null,
  needsYou: false,
  activity: "在改 login.ts",
  goalSummary: "登录页错误提示",
  grandchildCount: 0,
  grandchildNote: null,
  createdAtMs: NOW - 12 * MINUTE,
  updatedAt: new Date(NOW).toISOString(),
  branch: "feat/login",
  agent: { provider: "Claude", model: "Haiku 4.5" },
};

const detailFixture = {
  ...childRow,
  goal: "把登录页的错误提示改成中文",
  avoid: "",
  files: [
    { path: "src/app/login.ts", additions: 12, deletions: 3 },
    { path: "src/app/messages.ts", additions: 4, deletions: 0 },
  ],
  latestCommand: null,
  branch: "feat/login",
  prNumber: 42,
  outlook: "会改 2 个文件，约 16 行",
  handback: null,
};

function setup(input?: {
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly children?: ReadonlyArray<unknown>;
  readonly shellStatus?: string;
}) {
  state.commandCalls = [];
  state.commandResult = "success";
  state.canRefresh = true;
  state.refreshCalls = [];
  state.refreshResults = [];
  state.detailEnvironments = [];
  state.children = [...(input?.children ?? [])];
  state.detail = null;
  state.detailPending = false;
  state.detailRefreshes = 0;
  state.items = [];
  state.threadStatus = "live";
  state.canOperate = true;
  state.shell = {
    runtime: { status: input?.shellStatus ?? "running" },
    runtimeMode: "approval-required",
    interactionMode: "default",
  };
  state.subscribed.clear();
  useBackgroundTaskDetailStore.setState({ open: null });
  useRightPanelStore.setState({ byThreadKey: {} } as never, false);
  const projection = makeThreadProjectionFixture();
  state.projection = {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runs: [{ id: "run-1", ordinal: 1, status: "completed" }],
    subagents: [...(input?.subagents ?? [])],
    providerThreads: [],
    turnItems: [],
  };
}

function Canvas(props: {
  readonly width: number;
  readonly activeThreadId?: ThreadId;
  readonly timeline?: { readonly reveal: (rowId: string) => boolean };
}) {
  const container = { width: props.width, height: 700 };
  const lane = { padding: 48, minChatWidth: 640 };
  const card = resolveThreadDetailsCardLayout({ container, lane });
  const detailColumnPlacement = resolveDetailColumnLayout({ container, lane, card });
  return (
    <ToastProvider timeout={0}>
      <ChatCanvasContext
        value={
          {
            container,
            lane,
            layout: { chat: { left: 48, width: 600, insetStart: 0, insetEnd: 0 } },
            registerTimeline: () => {},
            timeline: props.timeline ?? null,
            registerTimelineReveal: () => {},
            measureDetailsCard: () => {},
            detailsCardTopInset: 0,
            preferredDetailsCard: card,
            detailsCardPlacement: card,
            detailColumnPlacement,
          } as never
        }
      >
        <div
          data-chat-canvas
          style={{ position: "relative", width: props.width, height: container.height }}
        >
          <aside
            data-test-card
            style={{
              position: "absolute",
              right: card?.right ?? 12,
              top: card?.y ?? 12,
              width: 280,
              height: 500,
              display: "grid",
              gridTemplateRows: "minmax(0, 1fr)",
              background: "var(--popover)",
            }}
          >
            <ThreadDetailsOverlayFrame
              threadRef={{ environmentId, threadId: props.activeThreadId ?? threadId }}
              overview="card"
            >
              <ThreadDetailsTasks
                environmentId={environmentId}
                threadId={props.activeThreadId ?? threadId}
              />
            </ThreadDetailsOverlayFrame>
          </aside>
        </div>
      </ChatCanvasContext>
    </ToastProvider>
  );
}

const claudeNative = () => subagent({ id: NodeId.make("claude-native"), title: "Claude 子代理" });
const detailPane = () => document.querySelector("[data-background-task-detail]");

it("opens in a column beside the card, with the blocks in order, and closes by button, Esc and a second click", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.detail = detailFixture;
  state.items = [
    { sourceItemId: "u1", item: { type: "user_message", text: LONG_PROMPT } },
    { sourceItemId: "f1", item: { type: "file_change", fileName: "src/app/login.ts" } },
  ];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  const row = screen.getByRole("button", { name: "改登录页" });

  // Closed: no pane, no subscription, the row is not selected.
  expect(detailPane()).toBeNull();
  expect(state.subscribed.size).toBe(0);
  await row.click();

  // Open: the column sits left of the card, 320px wide, with a 12px gap.
  const column = document.querySelector("[data-background-task-detail-column]")!;
  expect(column).not.toBeNull();
  const card = document.querySelector("[data-test-card]")!.getBoundingClientRect();
  const box = column.getBoundingClientRect();
  expect(box.width).toBe(320);
  expect(Math.round(card.left - box.right)).toBe(12);
  expect(box.top).toBe(card.top);
  expect(row.element().getAttribute("aria-expanded")).toBe("true");
  expect(row.element().hasAttribute("data-selected")).toBe(true);
  expect(state.subscribed.has("child-a")).toBe(true);

  const blocks = [...column.querySelectorAll("[data-detail-block]")].map((node) =>
    node.getAttribute("data-detail-block"),
  );
  expect(blocks).toEqual(["goal", "instruction", "agent", "files", "vcs", "summary", "process"]);
  const text = column.textContent ?? "";
  expect(text).toContain("把登录页的错误提示改成中文");
  expect(text).toContain("Claude · Haiku 4.5 · 已运行 12 分钟");
  expect(text).toContain("+12 −3");
  expect(text).toContain("2 个文件 +16 −3");
  expect(text).toContain("feat/login");
  expect(text).toContain("PR #42");
  expect(text).toContain("会改 2 个文件，约 16 行");
  // 走偏 has no data source yet: no line, no placeholder, even with 摘要 and 交回核对 present.
  expect(text).not.toContain("走偏");

  // The instruction is 15px/24px, folded past six lines, and opens in full on request.
  const prompt = column.querySelector<HTMLElement>(".ade-task-detail__prompt")!;
  const style = getComputedStyle(prompt);
  expect(style.fontSize).toBe("15px");
  expect(style.lineHeight).toBe("24px");
  expect(prompt.hasAttribute("data-folded")).toBe(true);
  expect(prompt.getBoundingClientRect().height).toBe(144);
  await page.getByRole("button", { name: "展开全文" }).click();
  expect(prompt.hasAttribute("data-folded")).toBe(false);
  expect(prompt.getBoundingClientRect().height).toBe(216);

  // Close button, then reopen.
  await page.getByRole("button", { name: "关闭详情" }).click();
  expect(detailPane()).toBeNull();
  expect(state.subscribed.size).toBe(0);
  expect(row.element().hasAttribute("data-selected")).toBe(false);
  await row.click();
  expect(detailPane()).not.toBeNull();

  // Esc, then reopen.
  await userEvent.keyboard("{Escape}");
  expect(detailPane()).toBeNull();
  await row.click();
  expect(detailPane()).not.toBeNull();

  // The same row again collapses it, and it can open once more.
  await row.click();
  expect(detailPane()).toBeNull();
  expect(state.subscribed.size).toBe(0);
  await row.click();
  expect(detailPane()).not.toBeNull();
});

it("scrolls a subagent row to its timeline row when the timeline renders it, and opens the detail when it does not", async () => {
  setup({
    subagents: [
      subagent({
        id: NodeId.make("claude-native"),
        title: "Claude 子代理",
        turnItemId: "item-subagent" as never,
      }),
    ],
  });
  const revealed: Array<string> = [];
  await using screen = await render(
    <Canvas width={1200} timeline={{ reveal: (rowId) => (revealed.push(rowId), true) }} />,
    { router: "/" },
  );
  await screen.getByRole("button", { name: "Claude 子代理" }).click();
  // The timeline has the row: it scrolls there and the detail pane stays closed.
  expect(revealed).toEqual(["item-subagent"]);
  expect(detailPane()).toBeNull();

  const missed: Array<string> = [];
  await using _fallback = await render(
    <Canvas width={1200} timeline={{ reveal: (rowId) => (missed.push(rowId), false) }} />,
    { router: "/" },
  );
  await page.getByRole("button", { name: "Claude 子代理" }).last().click();
  // No such timeline row: the click falls back to the detail pane.
  expect(missed).toEqual(["item-subagent"]);
  expect(detailPane()).not.toBeNull();
});

it("opens from the keyboard with Enter and gives focus back to the row when it closes", async () => {
  setup({ subagents: [claudeNative()], children: [childRow] });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  const row = screen.getByRole("button", { name: "改登录页" }).element() as HTMLElement;
  row.focus();
  await userEvent.keyboard("{Enter}");
  expect(detailPane()).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(detailPane()).toBeNull();
  expect(document.activeElement).toBe(row);
  await userEvent.keyboard("{Enter}");
  expect(detailPane()).not.toBeNull();
});

it("closes when the session changes", async () => {
  setup({ children: [childRow] });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  expect(detailPane()).not.toBeNull();
  await screen.rerender(<Canvas width={1200} activeThreadId={ThreadId.make("other")} />);
  expect(detailPane()).toBeNull();
  expect(useBackgroundTaskDetailStore.getState().open).toBeNull();
  await screen.rerender(<Canvas width={1200} activeThreadId={threadId} />);
  expect(detailPane()).toBeNull();
});

it("covers the card with a back control, not a second column, where the canvas has no room", async () => {
  setup({ children: [childRow] });
  await using screen = await render(<Canvas width={1000} />, { router: "/" });
  const row = screen.getByRole("button", { name: "改登录页" });
  await row.click();
  expect(document.querySelector("[data-background-task-detail-column]")).toBeNull();
  const pane = detailPane()!;
  expect(pane.getAttribute("data-placement")).toBe("merged");
  expect(pane.closest("[data-overview-frame]")).not.toBeNull();
  await page.getByRole("button", { name: "返回列表" }).click();
  expect(detailPane()).toBeNull();
  await row.click();
  expect(detailPane()).not.toBeNull();
});

it("says what a block waits for and what an agent does not provide", async () => {
  setup({ subagents: [claudeNative()] });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "Claude 子代理" }).click();
  const text = detailPane()!.textContent ?? "";
  expect(text).toContain("这个智能体不提供过程");
  expect(text).toContain("这个智能体不提供文件更改");
  expect(text).toContain("这个智能体不提供摘要");
  expect(text).not.toContain("走偏");
  // The instruction comes from the roster's prompt, with no thread to read.
  expect(text).toContain("盘点子会话");
  expect(state.subscribed.size).toBe(0);
  const input = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  expect(input.disabled).toBe(true);
});

it("shows the first frame as reading, keeps what it has across a reconnect, and fills when live", async () => {
  setup({ children: [childRow] });
  state.threadStatus = "synchronizing";
  state.detailPending = true;
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const read = () => detailPane()!.textContent ?? "";
  // First frame not here yet: neither an empty answer nor an invented one.
  expect(read()).toContain("正在读取…");
  expect(read()).not.toContain("还没有文件更改");

  state.detailPending = false;
  state.detail = detailFixture;
  state.items = [{ sourceItemId: "u1", item: { type: "user_message", text: "改登录页的提示" } }];
  state.threadStatus = "live";
  await screen.rerender(<Canvas width={1201} />);
  expect(read()).toContain("改登录页的提示");

  // A reconnect puts the thread back to synchronizing; the text it already has stays.
  state.threadStatus = "synchronizing";
  await screen.rerender(<Canvas width={1200} />);
  expect(read()).toContain("改登录页的提示");
});

it("re-reads the detail when the pushed row's revision moves, not when it repeats", async () => {
  setup({ children: [childRow] });
  state.detail = detailFixture;
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  expect(state.detailRefreshes).toBe(0);
  state.children = [{ ...childRow, activity: "在改 messages.ts" }];
  await screen.rerender(<Canvas width={1201} />);
  expect(state.detailRefreshes).toBe(0);
  state.children = [{ ...childRow, revision: 4 }];
  await screen.rerender(<Canvas width={1200} />);
  expect(state.detailRefreshes).toBe(1);
});

it.each([
  ["running", "在做", "running", "会打断它这一轮", false],
  ["a completed child", "做完", "completed", "会打断它这一轮", false],
  ["a cancelled child", "做完", "cancelled", "这条已经停了", true],
])("跟它说一句 for %s", async (_name, phase, shellStatus, note, disabled) => {
  setup({
    children: [
      {
        ...childRow,
        phase,
        reason: phase === "做完" ? "已合并" : "在跑",
        conclusion: shellStatus === "cancelled" ? "已取消" : phase === "做完" ? "已合并" : null,
      },
    ],
    shellStatus,
  });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  if (phase === "做完") await screen.getByRole("button", { name: /已完成 1/ }).click();
  await screen.getByRole("button", { name: "改登录页" }).click();
  const input = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  expect(detailPane()!.textContent).toContain(note);
  expect(input.disabled).toBe(disabled);
  if (disabled) return;
  await userEvent.type(input, "先别动 messages.ts{Enter}");
  expect(state.commandCalls).toHaveLength(1);
  expect(state.commandCalls[0]).toMatchObject({
    environmentId,
    input: {
      threadId: "child-a",
      dispatchMode: "steer",
      message: { text: "先别动 messages.ts", senderThreadId: "thread" },
    },
  });
  expect(input.value).toBe("");
});

it.each([
  ["folds into the turn", true, "会并进它正在做的这一轮"],
  ["restarts the turn", false, "会打断它这一轮"],
])("tells what 跟它说一句 does by the provider's steering: %s", async (_name, active, note) => {
  setup({ children: [childRow] });
  const projection = state.projection as {
    providerSessions: unknown[];
    providerThreads: unknown[];
    thread: { activeProviderThreadId: unknown };
  };
  projection.thread = { ...projection.thread, activeProviderThreadId: "pt-1" };
  projection.providerThreads = [{ id: "pt-1", providerSessionId: "ps-1" }];
  projection.providerSessions = [
    { id: "ps-1", capabilities: { turns: { supportsActiveSteering: active } } },
  ];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  expect(detailPane()!.textContent).toContain(note);
});

it("opens the child session in the side chat tab", async () => {
  setup({ children: [childRow] });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  await page.getByRole("button", { name: "打开会话" }).click();
  const parent = scopeThreadRef(environmentId, threadId);
  const surfaces = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    parent,
  ).surfaces;
  expect(surfaces.map((surface) => surface.id)).toEqual(["side-chat:child-a"]);
});

it("leaves no drawer or covering detail over a second child session's side chat", async () => {
  setup({ children: [childRow] });
  const parent = scopeThreadRef(environmentId, threadId);
  // A first child is already open in the panel, and the overview drawer is open too.
  useRightPanelStore.getState().openSideChat(parent, ThreadId.make("child-b"));
  useRightPanelStore.getState().setThreadPanelOpen(parent, "popover", true);
  await using screen = await render(<Canvas width={1000} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  expect(detailPane()).not.toBeNull();
  await page.getByRole("button", { name: "打开会话" }).click();

  expect(detailPane()).toBeNull();
  expect(useBackgroundTaskDetailStore.getState().open).toBeNull();
  const visibility =
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey[scopedThreadKey(parent)];
  expect(visibility?.popoverOpen ?? false).toBe(false);
});

it("leaves a command row as a plain group: no button role, nothing to open", async () => {
  setup({ subagents: [claudeNative()] });
  (state.projection as { providerThreads: unknown[] }).providerThreads = [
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
  ];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  const command = screen.container.querySelector<HTMLElement>(
    '[data-background-task-id="command:task-1"]',
  )!;
  expect(command.getAttribute("role")).toBe("group");
  expect(command.hasAttribute("tabindex")).toBe(false);
  expect(command.hasAttribute("aria-expanded")).toBe(false);
  command.click();
  expect(detailPane()).toBeNull();
  expect(useBackgroundTaskDetailStore.getState().open).toBeNull();
});

it("does not carry a half-typed message from one row to the next", async () => {
  setup({
    children: [
      childRow,
      { ...childRow, threadId: "child-b", title: "改注册页", goalSummary: "注册页" },
    ],
  });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const first = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  await userEvent.type(first, "先别动 messages.ts");
  expect(first.value).toBe("先别动 messages.ts");
  await screen.getByRole("button", { name: "改注册页" }).click();
  const second = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  expect(second.value).toBe("");
  await userEvent.type(second, "{Enter}");
  expect(state.commandCalls).toHaveLength(0);
});

it("keeps the text, shows the error and lets it be sent again when sending fails; an interrupt shows nothing", async () => {
  setup({ children: [childRow] });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const input = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  state.commandResult = "interrupted";
  await userEvent.type(input, "停一下{Enter}");
  expect(state.commandCalls).toHaveLength(1);
  expect(input.value).toBe("停一下");
  expect(document.body.textContent).not.toContain("无法发送给它");
  state.commandResult = "failure";
  await userEvent.type(input, "{Enter}");
  expect(state.commandCalls).toHaveLength(2);
  expect(input.value).toBe("停一下");
  await expect.element(page.getByText("无法发送给它")).toBeVisible();
  state.commandResult = "success";
  await userEvent.type(input, "{Enter}");
  expect(state.commandCalls).toHaveLength(3);
  expect(input.value).toBe("");
});

it("does not take a message for a provider's own subagent that has a thread to read", async () => {
  setup({
    subagents: [
      subagent({
        id: NodeId.make("codex-native"),
        title: "Codex 子代理",
        driver: ProviderDriverKind.make("codex"),
        childThreadId: ThreadId.make("codex-child"),
      }),
    ],
  });
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "Codex 子代理" }).click();
  expect(state.subscribed.has("codex-child")).toBe(true);
  expect(detailPane()!.textContent).toContain("这个智能体不接收消息");
  const input = page.getByLabelText("跟它说一句").element() as HTMLInputElement;
  expect(input.disabled).toBe(true);
});

it("reads a child on another computer's detail from the parent's environment, and says where the rest is", async () => {
  setup({ children: [{ ...childRow, environmentId: "remote" }] });
  state.threadStatus = "connecting";
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  expect(state.detailEnvironments.length).toBeGreaterThan(0);
  expect(new Set(state.detailEnvironments)).toEqual(new Set(["environment"]));
  await page.getByRole("button", { name: "展开过程" }).click();
  expect(detailPane()!.textContent).toContain("在另一台电脑上，打开会话查看");
  expect(detailPane()!.textContent).not.toContain("正在读取…");
});

it("leaves the 摘要 block out when the row's summary is off, and shows 走偏 text only when present", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.detail = {
    ...detailFixture,
    summaryState: "off",
    activityNote: null,
    drift: null,
    summaryFailure: null,
    outlook: null,
  };
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const column = document.querySelector("[data-background-task-detail-column]")!;
  await vi.waitFor(() => expect(column.textContent).toContain("2 个文件 +16 −3"));
  expect(column.querySelector('[data-detail-block="summary"]')).toBeNull();
  expect(column.textContent).not.toContain("摘要");
});

const refreshableChild = () => ({ ...detailFixture, summaryState: "none" });

it("asks the server to write the summary once when the pane opens, and not again when the revision moves", async () => {
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.detail = refreshableChild();
  state.refreshResults = [{ kind: "detail", detail: { ...detailFixture, summaryState: "ready" } }];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  expect(state.refreshCalls).toEqual([]);
  await screen.getByRole("button", { name: "改登录页" }).click();
  await vi.waitFor(() => expect(state.refreshCalls).toHaveLength(1));
  expect(state.refreshCalls[0]).toEqual({ environmentId, input: { threadId: "child-a" } });

  // The child keeps working: its pushed revision moves, the detail is read again, no new call.
  state.children = [{ ...childRow, revision: 4 }];
  await screen.rerender(<Canvas width={1201} />);
  expect(state.detailRefreshes).toBe(1);
  expect(state.refreshCalls).toHaveLength(1);
});

it("says 正在写摘要 while it waits, and 摘要没写成 with a 重试 that asks again once", async () => {
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.detail = refreshableChild();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.refreshResults = [
    { kind: "detail", detail: { ...detailFixture, summaryState: "failed" }, gate },
    { kind: "error", error: new Error("模型名不对") },
    {
      kind: "detail",
      detail: { ...detailFixture, summaryState: "ready", activityNote: "在改登录页" },
    },
  ];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const summary = () => document.querySelector('[data-detail-block="summary"]')!;
  await vi.waitFor(() => expect(summary().textContent).toContain("正在写摘要"));
  expect(summary().querySelector("[data-background-task-summary-retry]")).toBeNull();

  release();
  await vi.waitFor(() => expect(summary().textContent).toContain("摘要没写成"));
  expect(summary().textContent).not.toContain("正在写摘要");
  await page.getByRole("button", { name: "重试" }).click();
  await vi.waitFor(() => expect(state.refreshCalls).toHaveLength(2));

  // The second call itself errors: the same words, the same button.
  await vi.waitFor(() => expect(summary().textContent).toContain("摘要没写成"));
  await page.getByRole("button", { name: "重试" }).click();
  await vi.waitFor(() => expect(state.refreshCalls).toHaveLength(3));
  await vi.waitFor(() => expect(summary().textContent).toContain("在改登录页"));
  expect(summary().textContent).not.toContain("摘要没写成");
  expect(summary().querySelector("[data-background-task-summary-retry]")).toBeNull();
});

it("does not ask, and offers no 重试, without write permission", async () => {
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.canRefresh = false;
  state.detail = { ...detailFixture, summaryState: "failed" };
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  const summary = () => document.querySelector('[data-detail-block="summary"]')!;
  await vi.waitFor(() => expect(summary().textContent).toContain("摘要没写成"));
  expect(state.refreshCalls).toEqual([]);
  expect(summary().querySelector("[data-background-task-summary-retry]")).toBeNull();
});

it("shows the stored summary with no failure when the server does not know the RPC", async () => {
  setup({ subagents: [claudeNative()], children: [childRow] });
  state.detail = { ...detailFixture, summaryState: "ready", activityNote: "在改登录页" };
  state.refreshResults = [
    {
      kind: "error",
      error: { _tag: "RpcClientError", reason: { _tag: "RpcClientDefect" } },
    },
  ];
  await using screen = await render(<Canvas width={1200} />, { router: "/" });
  await screen.getByRole("button", { name: "改登录页" }).click();
  await vi.waitFor(() => expect(state.refreshCalls).toHaveLength(1));
  const summary = () => document.querySelector('[data-detail-block="summary"]')!;
  await vi.waitFor(() => expect(summary().textContent).toContain("在改登录页"));
  expect(summary().textContent).not.toContain("摘要没写成");
  expect(summary().textContent).not.toContain("正在写摘要");
  expect(summary().querySelector("[data-background-task-summary-retry]")).toBeNull();
});
