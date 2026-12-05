import type {
  DesktopSummonShortcutResult,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
  ServerConfig,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { assert, describe, it, vi } from "vite-plus/test";

import { startDesktopSummonShortcutSync, summonShortcutStatusAtom } from "./desktopSummonShortcut";
import {
  isDesktopOnlyCommand,
  summonFailureMessage,
  summonShortcutFrom,
} from "./desktopSummonShortcut.logic";

const shortcut = (key: string): KeybindingShortcut => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: true,
  modKey: true,
});
const rule = (command: string, key: string) =>
  ({ command, shortcut: shortcut(key) }) as ResolvedKeybindingsConfig[number];

describe("summonShortcutFrom", () => {
  it("is empty by default and takes the newest window.summon rule", () => {
    assert.isNull(summonShortcutFrom([rule("sidebar.toggle", "b")]));
    assert.deepEqual(
      summonShortcutFrom([
        rule("window.summon", "j"),
        rule("sidebar.toggle", "b"),
        rule("window.summon", "k"),
      ]),
      shortcut("k"),
    );
  });

  it("marks only window.summon as desktop-only", () => {
    assert.isTrue(isDesktopOnlyCommand("window.summon"));
    assert.isFalse(isDesktopOnlyCommand("sidebar.toggle"));
  });
});

describe("summonFailureMessage", () => {
  it.each([
    [
      { ok: false, reason: "in-use", restored: false },
      null,
      "Ctrl+Alt+K 已被其他应用占用，未能注册，当前没有全局快捷键。",
    ],
    [
      { ok: false, reason: "in-use", restored: true },
      "Ctrl+Alt+J",
      "Ctrl+Alt+K 已被其他应用占用，未能注册，仍使用 Ctrl+Alt+J。",
    ],
    [
      { ok: false, reason: "unsupported", restored: false },
      null,
      "Ctrl+Alt+K 不能用作全局快捷键，请加上 Ctrl、Alt 或 Shift 等修饰键（功能键除外），未能注册，当前没有全局快捷键。",
    ],
  ] as const)("%j", (result, previousLabel, expected) => {
    assert.strictEqual(
      summonFailureMessage(result, { keyLabel: "Ctrl+Alt+K", previousLabel }),
      expected,
    );
  });
});

describe("startDesktopSummonShortcutSync", () => {
  const setup = (results: ReadonlyArray<DesktopSummonShortcutResult> = []) => {
    const registry = AtomRegistry.make();
    const config = Atom.make<Pick<ServerConfig, "keybindings"> | null>(null);
    const queue = [...results];
    const setSummonShortcut = vi.fn(
      async (_next: KeybindingShortcut | null): Promise<DesktopSummonShortcutResult> =>
        queue.shift() ?? { ok: true },
    );
    const stop = startDesktopSummonShortcutSync(registry, { setSummonShortcut }, config);
    const setKeybindings = (keybindings: ResolvedKeybindingsConfig) =>
      registry.set(config, { keybindings });
    // The bridge answers from an already-resolved promise, so a few turns of the queue are enough.
    const settle = async () => {
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    };
    return { registry, setSummonShortcut, setKeybindings, settle, stop };
  };

  it("sends nothing before the config has loaded", async () => {
    const { setSummonShortcut, settle, stop } = setup();
    await settle();
    assert.equal(setSummonShortcut.mock.calls.length, 0);
    stop();
  });

  it("registers the bound key, re-registers on change, and clears when it is removed", async () => {
    const { setSummonShortcut, setKeybindings, settle, stop } = setup();
    setKeybindings([rule("window.summon", "j")]);
    setKeybindings([rule("window.summon", "j"), rule("sidebar.toggle", "b")]);
    await settle();
    setKeybindings([rule("window.summon", "k")]);
    await settle();
    setKeybindings([]);
    await settle();
    assert.deepEqual(
      setSummonShortcut.mock.calls.map(([next]) => next),
      [shortcut("j"), shortcut("k"), null],
    );
    stop();
  });

  it("shows why a key was refused, and drops the message once the key changes", async () => {
    const { registry, setKeybindings, settle, stop } = setup([
      { ok: false, reason: "in-use", restored: false },
    ]);
    setKeybindings([rule("window.summon", "j")]);
    await settle();
    const status = registry.get(summonShortcutStatusAtom);
    assert.equal(status.kind, "failed");
    if (status.kind === "failed") {
      assert.equal(status.key, JSON.stringify(shortcut("j")));
      assert.include(status.message, "已被其他应用占用");
    }
    setKeybindings([rule("window.summon", "k")]);
    await settle();
    assert.equal(registry.get(summonShortcutStatusAtom).kind, "idle");
    stop();
  });
});
