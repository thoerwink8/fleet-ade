import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import {
  dispatchCommandPalette,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ShortcutCheatsheetDialog } from "../components/ShortcutCheatsheet";
import { installCommandPaletteCommands } from "./commandPaletteCommands";
import { dispatchMenuAction } from "./dispatcher";

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+k", command: "commandPalette.toggle" },
]);

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
}

describe("command palette shortcuts", () => {
  it("stay inert on routes without the palette", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(null, { router: "/pair" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");

    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("open the palette while it is mounted, and it closes when it unmounts", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await screen.rerender(<div />);
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("lets shortcut recorders capture mod+/ but opens the cheatsheet from other editable targets", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const captured: string[] = [];
    const bindings = compileResolvedKeybindingsConfig([
      { key: "mod+/", command: "shortcutCheatsheet.toggle" },
    ]);
    await using screen = await render(
      <>
        <MountedPalette />
        <ShortcutCheatsheetDialog />
        <input
          aria-label="录制快捷键"
          data-keybinding-capture=""
          onKeyDown={(event) => {
            if (event.key === "/") captured.push(event.key);
          }}
        />
        <input aria-label="普通输入框" />
        <div
          aria-label="聊天输入框"
          contentEditable
          role="textbox"
          suppressContentEditableWarning
        />
      </>,
      { router: "/" },
    );
    using commands = new DisposableStack();
    commands.defer(installCommandPaletteCommands(screen.router!, { keybindings: () => bindings }));

    page.getByRole("textbox", { name: "录制快捷键" }).element().focus();
    await userEvent.keyboard("{Control>}/{/Control}");
    expect(captured).toEqual(["/"]);
    await expect.element(page.getByRole("heading", { name: "快捷键" })).not.toBeInTheDocument();

    for (const label of ["普通输入框", "聊天输入框"]) {
      page.getByRole("textbox", { name: label }).element().focus();
      await userEvent.keyboard("{Control>}/{/Control}");
      await expect.element(page.getByRole("heading", { name: "快捷键" })).toBeVisible();
      await vi.waitFor(() => {
        expect(document.activeElement?.getAttribute("data-slot")).toBe("dialog-panel");
      });
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("heading", { name: "快捷键" })).not.toBeInTheDocument();
    }
  });

  it("keep a child search open on a composing Escape", async () => {
    setup();
    await using screen = await render(
      <>
        <MountedPalette />
        <input aria-label="搜索文件" />
      </>,
      { router: "/" },
    );
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );
    dispatchCommandPalette({ _tag: "ToggleMode", mode: "files" });
    const input = page.getByRole("textbox", { name: "搜索文件" });
    await input.fill("にほん");

    for (const composition of [
      { key: "Escape", isComposing: true, keyCode: 27 },
      { key: "Escape", isComposing: false, keyCode: 229 },
    ]) {
      const event = new KeyboardEvent("keydown", {
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      input.element().dispatchEvent(event);
      expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
      expect(useCommandPaletteStore.getState()).toMatchObject({ open: true, mode: "files" });
      await expect.element(input).toHaveValue("にほん");
      await expect.element(input).toHaveFocus();
    }

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      keyCode: 27,
      bubbles: true,
      cancelable: true,
    });
    input.element().dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
  });
});

describe("openCommandPalette", () => {
  it("drops a request made while no palette is mounted", async () => {
    setup();
    await using screen = await render(null, { router: "/pair" });

    openCommandPalette({ open: "new-thread-in" });
    await screen.rerender(<MountedPalette />);
    expect(useCommandPaletteStore.getState()).toMatchObject({ open: false, openIntent: null });

    openCommandPalette({ open: "new-thread-in" });
    expect(useCommandPaletteStore.getState()).toMatchObject({
      open: true,
      openIntent: { kind: "new-thread-in" },
    });
  });
});

describe("commandPalette.toggle menu action", () => {
  it("opens the palette only while its commands are registered", async () => {
    setup();
    await using screen = await render(<MountedPalette />, { router: "/" });

    dispatchMenuAction("commandPalette.toggle", "cli");
    expect(useCommandPaletteStore.getState().open).toBe(false);

    using commands = new DisposableStack();
    commands.defer(installCommandPaletteCommands(screen.router!));
    dispatchMenuAction("commandPalette.toggle", "cli");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    commands.dispose();
    dispatchMenuAction("commandPalette.toggle", "cli");
    expect(useCommandPaletteStore.getState().open).toBe(true);
  });
});
