import type { KeybindingShortcut } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { toGlobalAccelerator } from "./summonAccelerator.ts";

const shortcut = (key: string, flags: Partial<KeybindingShortcut> = {}): KeybindingShortcut => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
  ...flags,
});

describe("toGlobalAccelerator", () => {
  it.each([
    [shortcut(" ", { modKey: true, shiftKey: true }), "CommandOrControl+Shift+Space"],
    [shortcut("j", { ctrlKey: true, altKey: true }), "Control+Alt+J"],
    [shortcut("arrowup", { modKey: true, altKey: true }), "CommandOrControl+Alt+Up"],
    [shortcut("enter", { metaKey: true }), "Meta+Return"],
    [shortcut("/", { modKey: true }), "CommandOrControl+/"],
    [shortcut("f12"), "F12"],
    [shortcut("f13", { shiftKey: true }), "Shift+F13"],
    // A bare printable key would be taken from every application.
    [shortcut("j"), null],
    [shortcut("enter"), null],
    // Keys Electron has no name for.
    [shortcut("f25", { modKey: true }), null],
    [shortcut("ä", { modKey: true }), null],
  ] as const)("%j -> %s", (input, expected) => {
    assert.strictEqual(toGlobalAccelerator(input), expected);
  });
});
