import type { KeybindingShortcut } from "@t3tools/contracts";

const NAMED_KEYS: Readonly<Record<string, string>> = {
  " ": "Space",
  enter: "Return",
  escape: "Escape",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
};

const FUNCTION_KEY = /^f([1-9]|1\d|2[0-4])$/;
const PRINTABLE_KEY = /^[a-z0-9]$/;
const PUNCTUATION_KEYS = new Set(["`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/"]);

/**
 * Electron accelerator for a keybinding shortcut, or null when it cannot be a system-wide key.
 * A key without a modifier would swallow that key in every application, so only function keys
 * may go without one.
 */
export function toGlobalAccelerator(shortcut: KeybindingShortcut): string | null {
  const key = shortcut.key.toLowerCase();
  const name = FUNCTION_KEY.test(key)
    ? key.toUpperCase()
    : (NAMED_KEYS[key] ??
      (PRINTABLE_KEY.test(key) ? key.toUpperCase() : PUNCTUATION_KEYS.has(key) ? key : null));
  if (name === null) return null;
  const modifiers = [
    ...(shortcut.modKey ? ["CommandOrControl"] : []),
    ...(shortcut.metaKey ? ["Meta"] : []),
    ...(shortcut.ctrlKey ? ["Control"] : []),
    ...(shortcut.altKey ? ["Alt"] : []),
    ...(shortcut.shiftKey ? ["Shift"] : []),
  ];
  if (modifiers.length === 0 && !FUNCTION_KEY.test(key)) return null;
  return [...modifiers, name].join("+");
}
