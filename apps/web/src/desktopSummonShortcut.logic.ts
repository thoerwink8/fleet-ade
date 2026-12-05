import type {
  DesktopSummonShortcutResult,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

export const SUMMON_COMMAND = "window.summon";

/** Commands only the desktop app can act on; the web client hides them. */
export function isDesktopOnlyCommand(command: string): boolean {
  return command === SUMMON_COMMAND;
}

/**
 * The key to register system-wide: the newest `window.summon` rule. Its `when` is ignored, since
 * no page state is visible to the operating system.
 */
export function summonShortcutFrom(
  keybindings: ResolvedKeybindingsConfig,
): KeybindingShortcut | null {
  return keybindings.findLast((rule) => rule.command === SUMMON_COMMAND)?.shortcut ?? null;
}

export type SummonShortcutStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "failed"; readonly key: string; readonly message: string };

export function summonFailureMessage(
  result: Extract<DesktopSummonShortcutResult, { ok: false }>,
  options: { readonly keyLabel: string; readonly previousLabel: string | null },
): string {
  const cause =
    result.reason === "in-use"
      ? `${options.keyLabel} 已被其他应用占用`
      : `${options.keyLabel} 不能用作全局快捷键，请加上 Ctrl、Alt 或 Shift 等修饰键（功能键除外）`;
  const tail = result.restored
    ? `未能注册，${options.previousLabel === null ? "仍使用原来的快捷键" : `仍使用 ${options.previousLabel}`}。`
    : "未能注册，当前没有全局快捷键。";
  return `${cause}，${tail}`;
}
