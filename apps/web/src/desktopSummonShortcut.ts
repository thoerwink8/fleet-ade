import type { KeybindingShortcut, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { AtomRegistry } from "effect/reactivity";

import {
  summonFailureMessage,
  summonShortcutFrom,
  type SummonShortcutStatus,
} from "./desktopSummonShortcut.logic";
import { formatShortcutLabel } from "./keybindings";
import { primaryServerConfigAtom } from "./state/server";

export const summonShortcutStatusAtom = Atom.make<SummonShortcutStatus>({ kind: "idle" }).pipe(
  Atom.keepAlive,
);

type SummonBridge = {
  readonly setSummonShortcut: NonNullable<Window["desktopBridge"]>["setSummonShortcut"];
};

/**
 * Keeps the desktop shell's system-wide "bring the window forward" key equal to the
 * `window.summon` keybinding. Nothing is sent until the config has loaded, so a window that is
 * still connecting cannot clear a key the shell already holds. A key that failed to register is
 * reported once on the settings page and tried again only after the setting changes.
 */
export function startDesktopSummonShortcutSync(
  registry: AtomRegistry.AtomRegistry,
  bridge: SummonBridge | undefined = window.desktopBridge,
  configAtom: Atom.Atom<Pick<ServerConfig, "keybindings"> | null> = primaryServerConfigAtom,
): () => void {
  if (bridge === undefined) return () => {};

  let applied: KeybindingShortcut | null = null;
  let lastSent: string | undefined;
  let sequence = 0;

  const sync = () => {
    const config = registry.get(configAtom);
    if (config === null) return;
    const wanted = summonShortcutFrom(config.keybindings);
    const serialized = JSON.stringify(wanted);
    if (serialized === lastSent) return;
    lastSent = serialized;
    const mine = ++sequence;
    const previous = applied;
    const platform = navigator.platform;
    void bridge
      .setSummonShortcut(wanted)
      .then((result) => {
        if (mine !== sequence) return;
        if (result.ok) {
          applied = wanted;
          registry.set(summonShortcutStatusAtom, { kind: "idle" });
          return;
        }
        if (!result.restored) applied = null;
        registry.set(summonShortcutStatusAtom, {
          kind: "failed",
          key: JSON.stringify(wanted),
          message: summonFailureMessage(result, {
            keyLabel: wanted === null ? "" : formatShortcutLabel(wanted, platform),
            previousLabel: previous === null ? null : formatShortcutLabel(previous, platform),
          }),
        });
      })
      .catch(() => {
        // The shell did not answer; try again on the next change instead of showing a stale error.
        if (mine === sequence) lastSent = undefined;
      });
  };

  return registry.subscribe(configAtom, sync, { immediate: true });
}
