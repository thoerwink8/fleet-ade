import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useServerConfigs,
  useThreadShell,
  useQuietThreadShells,
} from "../state/entities";
import { useDisconnectedEnvironmentIds } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";
import { ToastProvider } from "./ui/toast";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: ({ actions }: { actions?: ReactNode }) => <>{actions}</>,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { count: 2, hasCurrentThread: false, shift: false, picker: true },
    { count: 2, hasCurrentThread: false, shift: true, picker: false },
    { count: 1, hasCurrentThread: false, shift: false, picker: false },
    { count: 2, hasCurrentThread: true, shift: false, picker: false },
    { count: 2, hasCurrentThread: true, shift: true, picker: true },
  ] as const)(
    "$count projects, activeThread=$hasCurrentThread, shift=$shift: picker=$picker",
    async (scenario) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      const projects = [project("active"), project("idle")].slice(0, scenario.count);
      const currentProjectRef = {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      };
      const activeProjectRef = {
        environmentId: projects[scenario.count - 1]!.environmentId,
        projectId: projects[scenario.count - 1]!.id,
      };
      const activeThread = scenario.hasCurrentThread
        ? makeThreadFixture({
            environmentId: activeProjectRef.environmentId,
            projectId: activeProjectRef.projectId,
            id: ThreadId.make("active-thread"),
          })
        : null;
      const startThread = vi.fn().mockResolvedValue(null);
      vi.mocked(useProjects).mockReturnValue(projects);
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread,
        defaultProjectRef: currentProjectRef,
        defaultProjectFallbackReady: true,
        handleNewThread: startThread,
        routeDraftId: null,
        routeThreadRef: activeThread
          ? { environmentId: activeThread.environmentId, threadId: activeThread.id }
          : null,
      });
      vi.mocked(openCommandPalette).mockClear();
      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );

      await userEvent.click(screen.getByRole("button", { name: "新建会话", exact: true }), {
        modifiers: scenario.shift ? ["Shift"] : [],
      });

      if (scenario.picker) {
        expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
        expect(startThread).not.toHaveBeenCalled();
      } else {
        expect(openCommandPalette).not.toHaveBeenCalled();
        expect(startThread).toHaveBeenCalledExactlyOnceWith(
          scenario.hasCurrentThread ? activeProjectRef : currentProjectRef,
        );
      }
    },
  );
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `会话 ${index}`,
    turnCount: 1,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("会话 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "会话标题" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
        turnCount: 1,
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "再显示 25 个", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "正在加载…", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "正在加载…", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar disconnected column", () => {
  const MAC = EnvironmentId.make("mac");
  const failedRun = {
    runId: RunId.make("run-failed"),
    status: "failed" as const,
    requestedAt: null,
    startedAt: null,
    completedAt: "2026-03-09T10:00:00.000Z",
    assistantMessageId: null,
  };
  const macThread = (id: string, overrides = {}) =>
    makeThreadFixture({
      environmentId: MAC,
      projectId: ProjectId.make("mac-project"),
      id: ThreadId.make(id),
      title: id,
      runtime: null,
      turnCount: 1,
      ...overrides,
    });
  function mockSidebar(
    threads: ReadonlyArray<EnvironmentThreadShell>,
    openThread: EnvironmentThreadShell,
  ) {
    const activeProject = project("active");
    const routeThreadRef: ScopedThreadRef = {
      environmentId: openThread.environmentId,
      threadId: openThread.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
  }
  const tree = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );

  it("folds the 未连接 column, names the computer, and gives rows back on reconnect", async () => {
    using stack = new DisposableStack();
    stack.defer(() => localStorage.removeItem("t3code:sidebar:disconnected-expanded"));
    localStorage.removeItem("t3code:sidebar:disconnected-expanded");
    const activeProject = project("active");
    const local = threadShell(activeProject.id, 1);
    const failed = macThread("mac-failed", { latestRun: failedRun });
    const idle = macThread("mac-idle");
    mockSidebar([local, failed, idle], local);
    vi.mocked(useDisconnectedEnvironmentIds).mockReturnValue(new Set([MAC]));
    await using screen = await render(tree(), { router: "/local/thread-1" });

    const row = (id: string) => screen.container.querySelector(`[data-sidebar-row="mac:${id}"]`);
    const toggle = screen.getByTestId("sidebar-disconnected-shelf-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.element().textContent).toBe("未连接2");
    expect(row("mac-failed"), "a collapsed column lists no rows").toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-attention-header"]'),
      "its failed thread does not count under 等你处理",
    ).toBeNull();

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    const computer = screen.getByTestId("sidebar-disconnected-env-header");
    expect(computer.element().textContent).toContain("mac");
    expect(row("mac-failed")).not.toBeNull();
    expect(row("mac-idle")).not.toBeNull();
    expect(
      computer.element().compareDocumentPosition(row("mac-failed")!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      "rows follow the computer's name",
    ).toBeTruthy();
    expect(row("mac-failed")!.getAttribute("aria-disabled")).toBeNull();

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => expect(row("mac-failed")).toBeNull());

    vi.mocked(useDisconnectedEnvironmentIds).mockReturnValue(new Set());
    await screen.rerender(tree());
    expect(
      screen.container.querySelector('[data-testid="sidebar-disconnected-header"]'),
    ).toBeNull();
    await expect.element(screen.getByTestId("sidebar-attention-header")).toBeInTheDocument();
    expect(row("mac-failed")).not.toBeNull();
    expect(row("mac-idle")).not.toBeNull();
  });

  it("opens a disconnected row's cached thread on click without opening any connection", async () => {
    using stack = new DisposableStack();
    const key = "t3code:sidebar:disconnected-expanded";
    localStorage.setItem(key, "true");
    stack.defer(() => localStorage.removeItem(key));
    const activeProject = project("active");
    const local = threadShell(activeProject.id, 1);
    const cached = macThread("mac-cached");
    mockSidebar([local, cached], local);
    vi.mocked(useDisconnectedEnvironmentIds).mockReturnValue(new Set([MAC]));
    await using screen = await render(tree(), { router: "/local/thread-1" });

    const row = screen.container.querySelector<HTMLElement>('[data-sidebar-row="mac:mac-cached"]')!;
    expect(row.getAttribute("aria-disabled")).toBeNull();
    const sockets = vi.spyOn(globalThis, "WebSocket");
    const requests = vi.spyOn(globalThis, "fetch");
    stack.defer(() => {
      sockets.mockRestore();
      requests.mockRestore();
    });
    await userEvent.click(row);
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/mac/mac-cached"));
    expect(sockets).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
  });

  it("re-renders no row of another computer when one computer drops or returns", async () => {
    const activeProject = project("active");
    const others = Array.from({ length: 150 }, (_, index) => threadShell(activeProject.id, index));
    const mine = Array.from({ length: 3 }, (_, index) => macThread(`mac-${index}`));
    mockSidebar([...others, ...mine], others[0]!);
    vi.mocked(useDisconnectedEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(tree(), { router: "/local/thread-0" });
    await expect.element(screen.getByText("会话 149").first()).toBeInTheDocument();

    const lastPropsById = (since: number) => {
      const byId = new Map<string, Record<string, unknown>>();
      for (const [props] of vi.mocked(SortableThreadRow).mock.calls.slice(since)) {
        byId.set(props.sortableId, props);
      }
      return byId;
    };
    const before = lastPropsById(0);
    const mark = vi.mocked(SortableThreadRow).mock.calls.length;
    vi.mocked(useDisconnectedEnvironmentIds).mockReturnValue(new Set([MAC]));
    await screen.rerender(tree());
    const after = lastPropsById(mark);

    const changedKeys = new Set<string>();
    // The open row takes the sidebar's reveal callback, a new one per render, so it is left out.
    for (const thread of others.slice(1)) {
      const id = `${thread.environmentId}:${thread.id}`;
      const was = before.get(id)!;
      const now = after.get(id)!;
      for (const key of Object.keys({ ...was, ...now })) {
        if (!Object.is(was[key], now[key])) changedKeys.add(key);
      }
    }
    expect(
      [...changedKeys],
      "props of rows on the connected computer changed, so their memoized rows re-render",
    ).toEqual([]);
    expect(screen.getByTestId("sidebar-disconnected-shelf-toggle").element().textContent).toBe(
      "未连接3",
    );
  });
});

describe("sidebar card summary preview and counts", () => {
  it("renders summary preview, turn/task counts, and scrolls smoothly with 120 threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const activeProject = project("active");
    const threads = Array.from({ length: 120 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`thread-dense-${index}`),
        title: `会话 ${index + 1}`,
        updatedAt: new Date(Date.UTC(2026, 2, 10, 0, 120 - index, 0)).toISOString(),
        latestMessagePreview:
          index === 1
            ? { role: "user", text: "会话 2" }
            : {
                role: index % 2 === 0 ? "assistant" : "user",
                text: `这是第 ${index + 1} 条会话的最新进展摘要`,
              },
        turnCount: index + 1,
        pendingBackgroundTasks:
          index === 0
            ? [
                {
                  taskId: "task-1",
                  kind: "subagent",
                  description: "子代理任务",
                },
              ]
            : [],
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    await using screen = await render(
      <SidebarProvider style={{ height: 400, minHeight: 400 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-dense-0" },
    );

    const firstRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${activeProject.environmentId}:thread-dense-0"]`,
    )!;
    expect(firstRow.querySelector('[data-testid="sidebar-row-preview"]')).toBeNull();
    expect(firstRow.querySelector('[data-testid="sidebar-row-counts"]')).toBeNull();
    expect(firstRow.getBoundingClientRect().height).toBe(32);

    await userEvent.hover(firstRow);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-row-preview"]')?.textContent).toBe(
        "这是第 1 条会话的最新进展摘要",
      );
    });
    expect(document.querySelector('[data-testid="sidebar-row-counts"]')?.textContent).toBe(
      "1 轮 · 1 任务",
    );

    // Duplicate title preview is suppressed.
    const secondRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${activeProject.environmentId}:thread-dense-1"]`,
    )!;
    await userEvent.hover(secondRow);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-thread-details"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-testid="sidebar-row-preview"]')).toBeNull();
    expect(document.querySelector('[data-testid="sidebar-row-counts"]')?.textContent).toBe("2 轮");

    // User-authored preview carries the "你：" prefix.
    const thirdRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${activeProject.environmentId}:thread-dense-3"]`,
    )!;
    await userEvent.hover(thirdRow);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-row-preview"]')?.textContent).toBe(
        "你：这是第 4 条会话的最新进展摘要",
      );
    });

    expect(screen.container.querySelectorAll('[data-testid="sidebar-row-card"]')).toHaveLength(120);
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    viewport.scrollTop = 3000;
    expect(viewport.scrollTop).toBeGreaterThan(0);
  });
});

function createThreadListStore(initial: readonly EnvironmentThreadShell[]) {
  let threads = [...initial];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => threads,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    find: (ref: ScopedThreadRef) =>
      threads.find(
        (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
      ) ?? null,
    update: (
      threadId: ThreadId,
      updater: (thread: EnvironmentThreadShell) => EnvironmentThreadShell,
    ) => {
      threads = threads.map((thread) => (thread.id === threadId ? updater(thread) : thread));
      emit();
    },
  };
}

function createSettleRouteApp(initialPath: string) {
  function Shell() {
    return (
      <ToastProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          <Outlet />
        </SidebarProvider>
      </ToastProvider>
    );
  }
  const rootRoute = createRootRoute({ component: Shell });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$environmentId/$threadId",
  });
  return createRouter({
    routeTree: rootRoute.addChildren([threadRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

describe("sidebar thread settle", () => {
  const setupSettleFixture = (stack: DisposableStack) => {
    const activeProject = project("active");
    const threadX = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-x"),
      title: "会话 X",
      turnCount: 1,
    });
    const threadY = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-y"),
      title: "会话 Y",
      turnCount: 1,
    });
    const threadXRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threadX.id,
    };
    const store = createThreadListStore([threadX, threadY]);
    stack.defer(() =>
      ThreadUndo.invalidate("settle", `${activeProject.environmentId}:${threadX.id}`),
    );

    const settleCommand = vi.fn(async (input: { input: { threadId: ThreadId } }) => {
      store.update(input.input.threadId, (thread) => ({
        ...thread,
        settledOverride: "settled",
        settledAt: "2026-03-10T12:00:00.000Z",
      }));
      return AsyncResult.success(undefined);
    });
    const unsettleCommand = vi.fn(async (input: { input: { threadId: ThreadId } }) => {
      store.update(input.input.threadId, (thread) => ({
        ...thread,
        settledOverride: "active",
        settledAt: null,
      }));
      return AsyncResult.success(undefined);
    });

    const useStoreThreads = () =>
      useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const useStoreThread = (ref: ScopedThreadRef | null) => {
      useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      return ref ? store.find(ref) : null;
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockImplementation(useStoreThreads);
    vi.mocked(useThreadShell).mockImplementation(useStoreThread);
    vi.mocked(readThreadShell).mockImplementation((ref) => store.find(ref));
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: threadXRef,
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadXRef,
    });
    vi.mocked(useOrchestrationCommand).mockImplementation((command: unknown) => {
      if (command === threadEnvironment.settle) return settleCommand as never;
      if (command === threadEnvironment.unsettle) return unsettleCommand as never;
      return vi.fn().mockResolvedValue(AsyncResult.success(undefined)) as never;
    });

    return { activeProject, threadX, threadXRef, store, settleCommand, unsettleCommand };
  };

  it("keeps the active route on settle, moves the row into 已完成, and restores it via the undo toast", async () => {
    using stack = new DisposableStack();
    const { activeProject, threadX, settleCommand, unsettleCommand } = setupSettleFixture(stack);
    const rowKey = `${activeProject.environmentId}:${threadX.id}`;
    const router = createSettleRouteApp("/local/thread-x");
    await router.load();

    // Reads thread route params from a real $environmentId/$threadId route, which the default router lacks.
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const rowBefore = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${rowKey}"]`,
    )!;
    expect(rowBefore.getAttribute("data-sidebar-parent")).toBeNull();

    const settleButton = rowBefore.querySelector<HTMLButtonElement>(
      'button[aria-label="标为完成"]',
    )!;
    // Row actions stay hidden until the pointer is over the row.
    await userEvent.hover(rowBefore);
    await userEvent.click(settleButton);

    await vi.waitFor(() => {
      expect(settleCommand).toHaveBeenCalledOnce();
    });
    expect(router.state.location.pathname).toBe("/local/thread-x");

    const settledShelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    expect(settledShelf).not.toBeNull();
    if (settledShelf.getAttribute("aria-expanded") === "false") {
      await userEvent.click(settledShelf);
    }

    await vi.waitFor(() => {
      const settledRow = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${rowKey}"]`,
      );
      expect(settledRow?.getAttribute("data-sidebar-parent")).toBe("shelf:settled");
    });
    expect(router.state.location.pathname).toBe("/local/thread-x");

    await expect.element(page.getByText("已标为完成「会话 X」")).toBeVisible();
    const undoButton = page.getByRole("button", { name: "撤销" });
    await expect.element(undoButton).toBeVisible();
    await userEvent.click(undoButton);

    await vi.waitFor(() => {
      expect(unsettleCommand).toHaveBeenCalledOnce();
      const restoredRow = screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${rowKey}"]`,
      );
      expect(restoredRow?.getAttribute("data-sidebar-parent")).toBeNull();
    });
    expect(router.state.location.pathname).toBe("/local/thread-x");
  });
});

describe("sidebar current row neutral selection", () => {
  it("uses neutral --fa-selected without a blue border and keeps hover and focus-visible distinct", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const activeProject = project("active");
    const threadCurrent = threadShell(activeProject.id, 0);
    const threadOther = threadShell(activeProject.id, 1);
    const currentRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threadCurrent.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadCurrent, threadOther]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: currentRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: currentRef,
    });

    const root = document.documentElement;
    stack.defer(() => {
      root.classList.remove("dark");
      delete root.dataset.theme;
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const currentRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${activeProject.environmentId}:${threadCurrent.id}"]`,
    )!;
    const otherRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${activeProject.environmentId}:${threadOther.id}"]`,
    )!;
    const probe = document.createElement("div");
    document.body.append(probe);
    stack.defer(() => probe.remove());

    for (const appearance of ["light", "dark"] as const) {
      root.classList.toggle("dark", appearance === "dark");
      root.dataset.theme = appearance;
      probe.style.backgroundColor = "var(--fa-selected)";
      const expectedSelectedBg = getComputedStyle(probe).backgroundColor;
      const currentStyle = getComputedStyle(currentRow);
      const otherStyle = getComputedStyle(otherRow);

      expect(currentStyle.backgroundColor, `${appearance} current row bg`).toBe(expectedSelectedBg);
      expect(currentStyle.borderTopWidth, `${appearance} current row border`).toBe("0px");
      expect(currentStyle.boxShadow, `${appearance} current row shadow`).toBe("none");
      expect(parseFloat(currentStyle.borderRadius), `${appearance} radius`).toBeLessThanOrEqual(8);
      expect(otherStyle.backgroundColor, `${appearance} idle row bg`).toBe("rgba(0, 0, 0, 0)");
      expect(currentStyle.backgroundColor).not.toBe(otherStyle.backgroundColor);
    }

    await userEvent.hover(currentRow);
    expect(getComputedStyle(currentRow).backgroundImage).toContain("linear-gradient");

    await userEvent.unhover(currentRow);
    await userEvent.keyboard("{Tab}");
    currentRow.focus();
    await expect.element(currentRow).toHaveFocus();
    expect(currentRow.matches(":focus-visible"), "keyboard focus ring marker").toBe(true);
    probe.style.outlineWidth = "var(--fa-bw-focus)";
    expect(getComputedStyle(currentRow).outlineWidth).toBe(getComputedStyle(probe).outlineWidth);
    expect(getComputedStyle(currentRow).outlineStyle).toBe("solid");
  });
});
