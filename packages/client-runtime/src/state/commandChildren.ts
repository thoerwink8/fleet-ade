import type { ChildSummaryListItem, ChildSummaryStreamEvent } from "@t3tools/contracts";

/** The live child summaries of one commander session, keyed by child thread id. */
export type CommandChildrenState = ReadonlyMap<string, ChildSummaryListItem>;

export const EMPTY_COMMAND_CHILDREN: CommandChildrenState = new Map();

/**
 * Applies one pushed event. An `upsert` older than the row held (lower revision) is dropped, so
 * a late frame cannot undo a newer one; `deleted` removes the row. Returns the same map when the
 * event changes nothing.
 */
export function applyCommandChildrenEvent(
  state: CommandChildrenState,
  event: ChildSummaryStreamEvent,
): CommandChildrenState {
  if (event._tag === "deleted") {
    if (!state.has(event.threadId)) return state;
    const next = new Map(state);
    next.delete(event.threadId);
    return next;
  }
  const held = state.get(event.row.threadId);
  if (held !== undefined && held.revision > event.row.revision) return state;
  const next = new Map(state);
  next.set(event.row.threadId, event.row);
  return next;
}

/** Oldest first, the order the server lists them in. */
export function commandChildrenList(
  state: CommandChildrenState,
): ReadonlyArray<ChildSummaryListItem> {
  return [...state.values()].sort(
    (left, right) =>
      left.createdAtMs - right.createdAtMs || left.threadId.localeCompare(right.threadId),
  );
}
