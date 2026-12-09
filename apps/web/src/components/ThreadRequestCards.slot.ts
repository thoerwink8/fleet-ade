import { useSyncExternalStore } from "react";

/**
 * Where the cards dock: an in-flow strip the open session's composer keeps above itself. The
 * composer's height then already counts the cards, so the timeline makes room for them instead
 * of running under them. No slot (no composer on screen) leaves the cards floating.
 */
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

export function setRequestCardsSlot(element: HTMLElement | null): void {
  if (slot === element) return;
  slot = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRequestCardsSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => slot,
    () => null,
  );
}
