// The overview and the 后台任务 detail across window widths, in the real app shell: the drawer,
// its backdrop, Esc and focus belong to the shell's dialog tree, which a component rendered alone
// does not have (fleet-ade#326). Only the socket is fake; see test/fakeEnvironment.ts.
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ThreadId, type ChildSummaryDetail, type ChildSummaryListItem } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes seconds; importing it here keeps
// that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  assistantItem,
  emitChildSummary,
  emitThreadEvent,
  installFakeEnvironment,
  runningRun,
  threadWithHistory,
  userItem,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { backgroundWorkCounts } from "./threadDetailsTasks.logic";

// The header count derives its numbers through this; the spy counts how often it does.
vi.mock(import("./threadDetailsTasks.logic"), async (original) => {
  const actual = await original();
  return { ...actual, backgroundWorkCounts: vi.fn(actual.backgroundWorkCounts) };
});

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const NOW = Date.parse("2026-11-28T08:00:00.000Z");

function childOf(
  parent: ThreadId,
  name: string,
  patch: Partial<ChildSummaryListItem> = {},
): ChildSummaryListItem {
  return {
    threadId: ThreadId.make(`${parent}-${name}`),
    parentThreadId: parent,
    revision: 1,
    phase: "在做",
    reason: "",
    conclusion: null,
    needsYou: false,
    activity: `在改 ${name}`,
    goalSummary: `把 ${name} 改完`,
    grandchildCount: 0,
    grandchildNote: null,
    createdAtMs: NOW - 5 * 60_000,
    updatedAt: "2026-11-28T08:00:00.000Z",
    title: `子会话 ${name}`,
    ...patch,
  };
}

/** A commander with eight running children (so the list scrolls) and one waiting on the user. */
function commanderWithChildren(name: string, count = 8) {
  const base = threadWithHistory(name, 1);
  const children = [
    ...Array.from({ length: count }, (_, index) => childOf(base.id, `r${index}`)),
    childOf(base.id, "ask", { needsYou: true, reason: "等你批准" }),
  ];
  // The one-shot detail read of r2 answers with a changed file, so its detail has something to show.
  const r2 = children[2] ?? children[0]!;
  const detail: ChildSummaryDetail = {
    ...r2,
    goal: r2.goalSummary,
    avoid: "",
    files: [{ path: "apps/web/src/routes/login.tsx", additions: 4, deletions: 1 }],
    latestCommand: null,
    branch: "fix/login",
    commit: null,
    prNumber: null,
    outlook: null,
    handback: null,
    summaryState: "off",
    activityNote: null,
    drift: null,
    summaryFailure: null,
  };
  return {
    thread: {
      ...base,
      commander: true as const,
      children,
      childDetails: { [r2.threadId]: detail },
    },
    children,
  };
}

// The window the rest of this run expects, put back when a test that resized it ends.
const ORIGINAL_VIEWPORT = { width: window.innerWidth, height: window.innerHeight };

// One fixed set of sessions for every test: the app keeps its first shell snapshot of the
// environment across the tests of a file, so a later test's sessions must already be in it.
const COMMANDER = commanderWithChildren("narrow-commander");
const OTHER = commanderWithChildren("narrow-other");
// One short list: the overview is then shorter than the window, which a full-screen detail must still fill.
const SHORT = commanderWithChildren("narrow-short", 1);
const PLAIN = threadWithHistory("narrow-plain", 1);
const SESSIONS = [COMMANDER.thread, OTHER.thread, SHORT.thread, PLAIN];

async function setViewport(width: number, height: number): Promise<AsyncDisposable> {
  await page.viewport(width, height);
  return {
    [Symbol.asyncDispose]: () => page.viewport(ORIGINAL_VIEWPORT.width, ORIGINAL_VIEWPORT.height),
  };
}

/** Sizes the window so the chat canvas is `width` wide, whatever the sidebar takes. */
async function fitCanvas(width: number, height = 900) {
  await page.viewport(width, height);
  const taken = window.innerWidth - canvasWidth();
  if (taken !== 0) await page.viewport(width + taken, height);
  await vi.waitFor(() => expect(canvasWidth()).toBe(width));
}

async function openApp(thread: FakeThread, settings: Partial<ClientSettings> = {}) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  // The stores outlive a test, so each starts from a closed overview and no open detail.
  useBackgroundTaskDetailStore.setState({ open: null, reveal: null, focusDetail: false });
  for (const session of SESSIONS) {
    const ref = scopeThreadRef(ENVIRONMENT_ID, session.id);
    useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", false);
    useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", false);
  }
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const stack = new AsyncDisposableStack();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  try {
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
  return { router, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const chip = () => page.getByRole("button", { name: /运行中 · \d+ 等你处理，打开后台任务/ });
const drawer = () => page.getByRole("dialog", { name: "会话详情" });
const row = (name: string) => page.getByRole("button", { name: `子会话 ${name}`, exact: true });
const canvasWidth = () => document.querySelector<HTMLElement>("[data-chat-canvas]")!.clientWidth;
const drawerElement = () =>
  document.querySelector<HTMLElement>("[data-thread-details-panel='drawer']");

/** The focus stays inside the drawer's dialog: on the back control, and one Tab on is still in it. */
async function expectFocusKeptInDrawer() {
  const dialog = drawerElement()!;
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      document.querySelector("[data-background-task-detail-back]"),
    ),
  );
  expect(dialog.contains(document.activeElement)).toBe(true);
  await userEvent.tab();
  expect(dialog.contains(document.activeElement)).toBe(true);
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(document.querySelector("[data-background-task-detail-back]"));
}

it("counts the commander's rows in the header from the live subscription", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using _app = await openApp(thread);
  // Eight running, one waiting on the user: the heading's own rule.
  await expect.element(chip()).toHaveTextContent("8 运行中 · 1 等你处理");

  // A row that changes arrives as a pushed frame, and the count follows without a reload.
  await act(() =>
    emitChildSummary(thread.id, {
      _tag: "upsert",
      row: childOf(thread.id, "r0", { revision: 2, phase: "做完", conclusion: "已合并" }),
    }),
  );
  await expect.element(chip()).toHaveTextContent("7 运行中 · 1 等你处理");
});

it("keeps the header count still while the reply streams in", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1440, 900);
  await using _app = await openApp(thread);
  await expect.element(chip()).toBeVisible();
  const run = runningRun(thread.id, "stream-run", 3, "stream-user");
  await act(async () => {
    await emitThreadEvent(thread.id, { type: "run.created", payload: run });
    await emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: userItem(thread.id, run.id, "stream-user", 10, "Continue"),
    });
  });
  let text = "";
  let chunks = 0;
  const stream = () => {
    text += `word${(chunks += 1)}

`;
    return act(() =>
      emitThreadEvent(thread.id, {
        type: "turn-item.updated",
        payload: assistantItem(thread.id, run.id, "stream-assistant", 11, text, true),
      }),
    );
  };
  // The first chunk adds the item, which is structure; only the chunks after it are text.
  await stream();
  const derived = vi.mocked(backgroundWorkCounts);
  const before = derived.mock.calls.length;
  for (let delta = 0; delta < 4; delta++) await stream();
  await expect.element(page.getByText(`word${chunks}`)).toBeVisible();
  expect(derived.mock.calls.length).toBe(before);
});

it("takes the focus to the 后台任务 heading, in view, when the header count is pressed on a wide window with the card closed and with it open", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1440, 520);
  await using _app = await openApp(thread);
  const heading = () => document.querySelector<HTMLElement>("[data-thread-details-tasks-heading]")!;
  const inView = () => {
    const box = heading().getBoundingClientRect();
    const card = document
      .querySelector("[data-thread-details-panel='inline']")!
      .getBoundingClientRect();
    return (
      box.height > 0 &&
      box.top >= Math.max(0, card.top) &&
      box.bottom <= Math.min(window.innerHeight, card.bottom)
    );
  };

  // Closed: the press opens the card and the section takes the focus.
  await userEvent.click(chip());
  await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  expect(inView()).toBe(true);

  // Open, with its content scrolled away from the heading: the press brings the heading back.
  const scroller = heading().closest<HTMLElement>("[data-slot='scroll-area-viewport']")!;
  // A short window makes the card scroll, and scrolled to the end the heading is out of view.
  expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
  scroller.scrollTop = scroller.scrollHeight;
  (document.activeElement as HTMLElement).blur();
  expect(scroller.scrollTop).toBeGreaterThan(0);
  expect(inView()).toBe(false);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await userEvent.click(chip());
  await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  expect(inView()).toBe(true);
});

it("opens the drawer with the focus inside it when the 后台任务 section is hidden", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using _app = await openApp(thread, { threadDetailsItems: { tasks: false } });
  await expect.element(chip()).toBeVisible();

  for (const attempt of [1, 2]) {
    await userEvent.click(chip());
    await expect.element(drawer()).toBeVisible();
    // No section can answer a reveal, so none is left waiting, and the dialog still takes focus.
    expect(useBackgroundTaskDetailStore.getState().reveal, `attempt ${attempt}`).toBeNull();
    await vi.waitFor(() => expect(drawerElement()!.contains(document.activeElement)).toBe(true));
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(drawerElement()).toBeNull());
  }
});

it("keeps 选择要显示的内容 visible when every section is hidden on a started thread", async () => {
  const thread: FakeThread = PLAIN;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1440, 800);
  await using _app = await openApp(thread, {
    threadDetailsItems: {
      tasks: false,
      environment: false,
      openIn: false,
      scripts: false,
      branch: false,
      gitActions: false,
      changes: false,
      automations: false,
      sideChats: false,
      usage: false,
      context: false,
      mcp: false,
    },
  });
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await expect.element(page.getByRole("button", { name: "选择要显示的内容" })).toBeVisible();
});

it("shows old-server message without requesting status when mcpServerStatus capability is absent", async () => {
  const thread: FakeThread = PLAIN;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1440, 800);
  await using _app = await openApp(thread);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await userEvent.click(page.getByRole("button", { name: "展开 MCP 服务器" }));
  await expect.element(page.getByText("后台服务版本较旧，不能查看 MCP 服务器。")).toBeVisible();
});

it("shows no count on a session that is not a commander", async () => {
  const thread: FakeThread = PLAIN;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using _app = await openApp(thread);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expect(chip().query()).toBeNull();
});

it("opens the drawer on the 后台任务 section, and closes it by Esc, by the close button and by a click outside, each returning focus to the header count", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using _app = await openApp(thread);
  // A canvas under 1012px leaves no room for the inline card: the overview is a drawer.
  await fitCanvas(900);

  const closers: ReadonlyArray<{ readonly name: string; readonly close: () => Promise<void> }> = [
    { name: "Esc", close: () => userEvent.keyboard("{Escape}") },
    {
      name: "close button",
      close: () => userEvent.click(page.getByRole("button", { name: "关闭会话详情" })),
    },
    {
      name: "click outside",
      close: () =>
        page
          .elementLocator(document.querySelector<HTMLElement>("[data-slot='sheet-backdrop']")!)
          .click({ position: { x: 20, y: 300 } }),
    },
  ];
  for (const { name, close } of closers) {
    await userEvent.click(chip());
    await expect.element(drawer()).toBeVisible();
    // The shell's dialog tree skips a backdrop unless it is forced; this one must be painted.
    const backdrop = document.querySelector<HTMLElement>("[data-slot='sheet-backdrop']")!;
    expect(backdrop.getBoundingClientRect().width).toBe(window.innerWidth);
    expect(getComputedStyle(backdrop).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    // The count asked for the section: it has the focus and is in view.
    const heading = document.querySelector<HTMLElement>("[data-thread-details-tasks-heading]")!;
    expect(document.activeElement).toBe(heading);
    expect(drawerElement()!.getBoundingClientRect().width).toBeGreaterThanOrEqual(400);

    await close();
    await vi.waitFor(() => expect(drawerElement(), name).toBeNull());
    expect(document.activeElement, name).toBe(chip().element());
  }
});

it("opens a row's detail over the whole window at 390 and goes back with the back button or Esc, keeping the list where it was and the input at 16px", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(390, 800);
  await using _app = await openApp(thread);
  await userEvent.click(chip());
  await expect.element(drawer()).toBeVisible();
  const list = document.querySelector<HTMLElement>("[data-background-task-list]")!;
  list.scrollTop = 96;
  expect(list.scrollTop).toBeGreaterThan(0);

  for (const back of [
    () => userEvent.click(page.getByRole("button", { name: "返回列表" })),
    () => userEvent.keyboard("{Escape}"),
  ]) {
    await userEvent.click(row("r5"));
    const detail = page.getByRole("region", { name: "任务详情" });
    await expect.element(detail).toBeVisible();
    // Opening scrolled the row into view; this is the place the list must come back to.
    const scrolled = document.querySelector<HTMLElement>("[data-background-task-list]")!.scrollTop;
    // Full screen: the drawer takes the window, and the detail fills the drawer.
    expect(drawerElement()!.getBoundingClientRect().width).toBe(window.innerWidth);
    const box = detail.element().getBoundingClientRect();
    expect(box.width).toBe(window.innerWidth);
    // ...and the window's whole height, with no strip of the list left below it.
    expect(box.top).toBe(0);
    expect(box.height).toBe(window.innerHeight);
    expect(drawerElement()!.getBoundingClientRect().height).toBe(window.innerHeight);
    await expectFocusKeptInDrawer();
    // 16px keeps iOS from zooming the page when the field takes focus.
    const input = document.querySelector<HTMLInputElement>("[data-background-task-detail] input")!;
    expect(getComputedStyle(input).fontSize).toBe("16px");

    await back();
    await expect.element(detail).not.toBeInTheDocument();
    // The drawer is still open on the list, which kept its place.
    await expect.element(drawer()).toBeVisible();
    expect(document.querySelector<HTMLElement>("[data-background-task-list]")!.scrollTop).toBe(
      scrolled,
    );
    expect(document.activeElement).toBe(row("r5").element());
  }
});

it("leaves the focus alone when a resize moves an open detail from the column into the card", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1440, 900);
  await using _app = await openApp(thread);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await fitCanvas(1200);
  await userEvent.click(row("r2"));
  const field = page.elementLocator(
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLElement>(
        "[data-background-task-detail-column] input",
      );
      expect(input).not.toBeNull();
      return input!;
    }),
  );
  await userEvent.click(field);

  // The column no longer fits: the detail is drawn into the card, and does not take the focus.
  await fitCanvas(1100);
  const detail = page.getByRole("region", { name: "任务详情" });
  await expect.element(detail).toBeVisible();
  expect(document.activeElement).not.toBe(
    document.querySelector("[data-background-task-detail-back]"),
  );
  await userEvent.keyboard(" ");
  await expect.element(detail).toBeVisible();
});

it("gives the focus to the back button when a row is opened by keyboard in the merged layout", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1280, 900);
  await using _app = await openApp(thread);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await fitCanvas(1100);
  row("r1").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("region", { name: "任务详情" })).toBeVisible();
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      document.querySelector("[data-background-task-detail-back]"),
    ),
  );
});

it("drops a header-count request nothing answered when the overview closes, in the drawer and in the card", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const key = scopedThreadKey(ref);
  const details = useBackgroundTaskDetailStore;
  await using _viewport = await setViewport(1024, 800);
  // No section is mounted to answer the request (it is hidden), as when it has not loaded yet.
  await using _app = await openApp(thread, { threadDetailsItems: { tasks: false } });

  await act(async () => {
    details.getState().requestReveal(scopedThreadKey(ref));
    useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", true);
  });
  await expect.element(drawer()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(drawerElement()).toBeNull());
  expect(details.getState().reveal, key).toBeNull();
  expect(document.activeElement?.closest("[data-thread-details-tasks]")).toBeNull();

  await page.viewport(1440, 900);
  await act(async () => {
    details.getState().requestReveal(scopedThreadKey(ref));
    useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true);
  });
  await expect
    .poll(() => document.querySelector("[data-thread-details-panel='inline']"))
    .not.toBeNull();
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", false));
  await vi.waitFor(() => expect(details.getState().reveal).toBeNull());
});

it("does not let a header-count request nobody answered take the focus after the window changes mode", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1440, 900);
  await using _app = await openApp(thread);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  // The count asked while no section was there to answer (the card closed), then the window narrows
  // into the drawer mode, which is not opened.
  await act(() => useBackgroundTaskDetailStore.getState().requestReveal(scopedThreadKey(ref)));
  await fitCanvas(900);
  await vi.waitFor(() => expect(drawerElement()).toBeNull());
  expect(useBackgroundTaskDetailStore.getState().reveal).toBeNull();

  // Typing in the composer, then the window widens and the card opens: the focus stays put.
  const editor = page.getByTestId("composer-editor").element() as HTMLElement;
  editor.focus();
  expect(document.activeElement).toBe(editor);
  await fitCanvas(1200);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  await vi.waitFor(() =>
    expect(document.querySelector("[data-thread-details-tasks-heading]")).not.toBeNull(),
  );
  expect(document.activeElement).toBe(editor);
});

it("drops a request made for one session when the window switches to another", async () => {
  const first = COMMANDER;
  const second = OTHER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, first.thread.id);
  await using _viewport = await setViewport(1024, 800);
  await using app = await openApp(first.thread, { threadDetailsItems: { tasks: false } });
  await act(async () => {
    useBackgroundTaskDetailStore.getState().requestReveal(scopedThreadKey(ref));
    useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", true);
  });
  await expect.element(drawer()).toBeVisible();
  expect(useBackgroundTaskDetailStore.getState().reveal).toBe(scopedThreadKey(ref));

  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.thread.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(useBackgroundTaskDetailStore.getState().reveal).toBeNull());
});

it("opens a row's detail full screen at 1024 with the focus kept in the drawer, and Esc goes back to the list", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 768);
  await using _app = await openApp(thread);
  await userEvent.click(chip());
  await expect.element(drawer()).toBeVisible();
  await userEvent.click(row("r4"));
  const detail = page.getByRole("region", { name: "任务详情" });
  await expect.element(detail).toBeVisible();
  const box = detail.element().getBoundingClientRect();
  expect(box.height).toBe(window.innerHeight);
  await expectFocusKeptInDrawer();

  await userEvent.keyboard("{Escape}");
  await expect.element(detail).not.toBeInTheDocument();
  await expect.element(drawer()).toBeVisible();
  expect(document.activeElement).toBe(row("r4").element());
});

it("fills the window height with the full-screen detail when the overview list is short", async () => {
  const { thread } = SHORT;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(390, 844);
  await using _app = await openApp(thread);
  await userEvent.click(chip());
  await userEvent.click(row("r0"));
  const detail = page.getByRole("region", { name: "任务详情" });
  await expect.element(detail).toBeVisible();
  const box = detail.element().getBoundingClientRect();
  expect(box.top).toBe(0);
  expect(box.height).toBe(window.innerHeight);
  const pane = document.querySelector<HTMLElement>("[data-background-task-detail]")!;
  expect(pane.getBoundingClientRect().height).toBe(window.innerHeight);
});

it("carries a detail opened in the drawer into the column when the window widens, then through the card and the drawer and back, without losing it", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using _app = await openApp(thread);
  const detail = page.getByRole("region", { name: "任务详情" });
  const column = () => document.querySelector("[data-background-task-detail-column]");

  // The detail is opened in the narrow window's drawer, with the card never opened.
  await userEvent.click(chip());
  await userEvent.click(row("r2"));
  await expect.element(detail).toBeVisible();
  expect(drawerElement()).not.toBeNull();

  // Widened: the drawer's open detail moves to the card, and its row to the detail column.
  await page.viewport(1440, 900);
  await expect.poll(column).not.toBeNull();
  await vi.waitFor(() => expect(drawerElement()).toBeNull());
  expect(document.querySelector("[data-thread-details-panel='inline']")).not.toBeNull();
  expect(detail.query()).toBeNull();
  await expect.element(page.getByText("apps/web/src/routes/login.tsx")).toBeVisible();
  await fitCanvas(1200);
  await expect.poll(column).not.toBeNull();

  // Narrower: the card is inline but the second column does not fit, so the detail covers the
  // card, with the same open row.
  await fitCanvas(1100);
  await expect.element(detail).toBeVisible();
  expect(column()).toBeNull();
  expect(document.querySelector("[data-thread-details-panel='inline']")).not.toBeNull();
  const covering = detail.element().getBoundingClientRect();
  const card = document
    .querySelector("[data-thread-details-panel='inline']")!
    .getBoundingClientRect();
  expect(covering.width).toBeLessThanOrEqual(card.width);
  await expect.element(page.getByRole("button", { name: "返回列表" })).toBeVisible();

  // Narrower still: the card cannot sit inline, so the overview becomes the drawer and the
  // detail goes full screen, still on the same row.
  await fitCanvas(900);
  await expect.element(drawer()).toBeVisible();
  await expect.element(detail).toBeVisible();
  expect(drawerElement()!.getBoundingClientRect().width).toBe(window.innerWidth);

  // And back to wide: the drawer's open state moves to the card, and the detail to its column.
  await fitCanvas(1200);
  await expect.poll(column).not.toBeNull();
  await vi.waitFor(() => expect(drawerElement()).toBeNull());
  expect(document.querySelector("[data-thread-details-panel='inline']")).not.toBeNull();
});

it("opens, closes and opens again a detail that covers the card, by the back button and by Esc", async () => {
  const { thread } = COMMANDER;
  using _environment = installFakeEnvironment(SESSIONS);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _viewport = await setViewport(1280, 900);
  await using _app = await openApp(thread);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", true));
  // The card is inline and the second column does not fit: the detail covers the card.
  await fitCanvas(1100);
  const detail = page.getByRole("region", { name: "任务详情" });
  const exits: ReadonlyArray<() => Promise<void>> = [
    () => userEvent.click(page.getByRole("button", { name: "返回列表" })),
    () => userEvent.keyboard("{Escape}"),
  ];
  for (const exit of exits) {
    await userEvent.click(row("r1"));
    await expect.element(detail).toBeVisible();
    await exit();
    await expect.element(detail).not.toBeInTheDocument();
    // The list is back and usable, so opening it again works.
    await expect.element(row("r1")).toBeVisible();
  }
});

it("drops the drawer and the detail when the session changes", async () => {
  const first = COMMANDER;
  const second = OTHER;
  using _environment = installFakeEnvironment(SESSIONS);
  await using _viewport = await setViewport(1024, 800);
  await using app = await openApp(first.thread);
  await userEvent.click(chip());
  await userEvent.click(row("r3"));
  await expect.element(page.getByRole("region", { name: "任务详情" })).toBeVisible();

  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.thread.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(drawerElement()).toBeNull());
  expect(useBackgroundTaskDetailStore.getState().open).toBeNull();
  // The next session opens again, from the start.
  await userEvent.click(chip());
  await expect.element(drawer()).toBeVisible();
  expect(page.getByRole("region", { name: "任务详情" }).query()).toBeNull();
});
