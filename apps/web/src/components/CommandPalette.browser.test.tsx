import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { registerMenuAction } from "../shortcuts/dispatcher";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  useVisibleThreadShells: () => entities.threads,
}));

function setup(state: { projects?: ReadonlyArray<Project>; threads?: ReadonlyArray<Thread> } = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
}

describe("CommandPalette open intents", () => {
  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [
        makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread", turnCount: 1 }),
      ],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          输入框
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([{ environmentId, threadId }]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("toggles the main sidebar from the executable command list", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    const toggleSidebar = vi.fn();
    const unregister = registerMenuAction("sidebar.toggle", toggleSidebar);
    try {
      openCommandPalette({ query: "切换主侧栏" });
      const command = page.getByRole("option", { name: /^切换主侧栏/ });
      await expect.element(command).toBeVisible();
      await userEvent.click(command);
      expect(toggleSidebar).toHaveBeenCalledOnce();
      expect(useCommandPaletteStore.getState().open).toBe(false);
    } finally {
      unregister();
    }
  });

  it("toggles command-line control from the palette", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    const open = () => openCommandPalette({ query: "Allow command-line control of this window" });
    open();
    const allow = page.getByRole("option", { name: "允许命令行控制当前窗口" });
    await expect.element(allow).toBeVisible();
    await userEvent.click(allow);
    open();
    const revoke = page.getByRole("option", { name: "关闭当前窗口的命令行控制" });
    await expect.element(revoke).toBeVisible();
    await userEvent.click(revoke);
    open();
    await expect.element(allow).toBeVisible();
  });
  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("搜索…")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect.element(page.getByPlaceholder("搜索命令、项目和会话…")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^在以下位置新建会话/ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("搜索…")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");

    await userEvent.keyboard("{Backspace}");
    await expect.element(page.getByPlaceholder("搜索命令、项目和会话…")).toHaveFocus();
  });

  it("closes on Esc and returns focus to the opener", async () => {
    setup();
    await using _screen = await render(
      <CommandPalette>
        <button type="button">回到这里</button>
      </CommandPalette>,
    );
    const opener = page.getByRole("button", { name: "回到这里" });
    opener.element().focus();
    openCommandPalette({});
    await expect.element(page.getByPlaceholder("搜索命令、项目和会话…")).toHaveFocus();
    await userEvent.keyboard("速查");
    await expect.element(page.getByRole("option", { name: /^快捷键速查(?!设置)/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("搜索命令、项目和会话…");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it("opens a searched project's latest listed thread, not a newer subagent", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("shows row shortcuts and keyboard footer at every window width, and hides them on touch", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({});

    await expect.element(page.getByRole("option", { name: /快捷键速查/ })).toBeVisible();
    expect(document.querySelectorAll('[data-slot="command-shortcut"]').length).toBeGreaterThan(0);
    await expect.element(page.getByText("移动", { exact: true })).toBeVisible();
    await expect.element(page.getByText("关闭", { exact: true })).toBeVisible();

    // A narrow desktop window still has a keyboard, so width alone never hides the hints.
    await page.viewport(390, 844);
    await expect.element(page.getByRole("option", { name: /快捷键速查/ })).toBeVisible();
    expect(document.querySelectorAll('[data-slot="command-shortcut"]').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-slot="command-footer"]')).not.toBeNull();

    await page.viewport(1194, 834);
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-slot="command-shortcut"]').length).toBeGreaterThan(0);
      expect(document.querySelector('[data-slot="command-footer"]')).not.toBeNull();
    });

    const realMatchMedia = window.matchMedia.bind(window);
    using _touch = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        realMatchMedia(
          query === "(pointer: coarse)"
            ? "all"
            : query === "(any-pointer: fine)"
              ? "not all"
              : query,
        ),
      );
    await screen.rerender(<CommandPalette>{null}</CommandPalette>);
    await act(() => {
      openCommandPalette({ query: "" });
    });

    await expect.element(page.getByRole("option", { name: /快捷键速查/ })).toBeVisible();
    expect(document.querySelectorAll('[data-slot="command-shortcut"]')).toHaveLength(0);
    expect(document.querySelector('[data-slot="command-footer"]')).toBeNull();
  });

  it("filters as you type, keeps Home and End on the caret, runs on Enter, and Escape returns focus", async () => {
    setup();
    await using screen = await render(
      <>
        <button type="button">打开之前</button>
        <CommandPalette>{null}</CommandPalette>
      </>,
    );
    const opener = screen.getByRole("button", { name: "打开之前" });
    opener.element().focus();
    openCommandPalette({});

    const input = page.getByPlaceholder("搜索命令、项目和会话…");
    await expect.element(input).toHaveFocus();
    await input.fill("快捷键速查");
    await expect.element(page.getByRole("option", { name: /^快捷键速查(?!设置)/ })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /^在以下位置新建会话/ }))
      .not.toBeInTheDocument();
    const field = input.element();
    if (!(field instanceof HTMLInputElement)) throw new Error("expected a text field");
    expect(field.selectionStart).toBe("快捷键速查".length);
    await userEvent.keyboard("{Home}");
    expect(field.selectionStart).toBe(0);
    await userEvent.keyboard("{End}");
    expect(field.selectionStart).toBe("快捷键速查".length);

    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();

    opener.element().focus();
    openCommandPalette({ query: "快捷键速查" });
    const reopened = page.getByPlaceholder("搜索命令、项目和会话…");
    await expect.element(reopened).toHaveFocus();
    const cheatsheet = page.getByRole("option", { name: /^快捷键速查(?!设置)/ });
    await expect.element(cheatsheet).toBeVisible();
    if (!cheatsheet.element().hasAttribute("data-highlighted")) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await expect.element(cheatsheet).toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByPlaceholder("搜索命令、项目和会话…")).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  });

  it("leaves a nested page on Backspace when the field is empty", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ open: "new-thread-in" });
    const nested = page.getByPlaceholder("搜索…");
    await expect.element(nested).toHaveFocus();
    await userEvent.keyboard("{Backspace}");
    await expect.element(page.getByPlaceholder("搜索命令、项目和会话…")).toHaveFocus();
    await expect.element(nested).not.toBeInTheDocument();
  });
});
