import { useSyncExternalStore } from "react";

// The strip above the open session's composer, where the cards dock so the timeline makes room.
// Composers can stack (side chat), so the latest strip wins and letting go removes only its own.
const slots: HTMLElement[] = [];
const listeners = new Set<() => void>();

function publish() {
  for (const listener of listeners) listener();
}

/** A stable ref callback for the strip: registers on mount, lets go on unmount. */
export function requestCardsSlotRef(element: HTMLElement | null): () => void {
  if (element === null) return () => {};
  slots.push(element);
  publish();
  return () => {
    const index = slots.lastIndexOf(element);
    if (index === -1) return;
    slots.splice(index, 1);
    publish();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRequestCardsSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => slots[slots.length - 1] ?? null,
    () => null,
  );
}
