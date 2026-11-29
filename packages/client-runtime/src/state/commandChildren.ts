import type { ChildSummaryListItem, ChildSummaryStreamEvent } from "@t3tools/contracts";
import * as Stream from "effect/Stream";

/** The live child summaries of one commander session, keyed by child thread id. */
export type CommandChildrenState = ReadonlyMap<string, ChildSummaryListItem>;

export const EMPTY_COMMAND_CHILDREN: CommandChildrenState = new Map();

/**
 * Applies one pushed event. A `snapshot` replaces everything held, so a reconnect starts from the
 * server's list and a row deleted while disconnected goes away. An `upsert` older than the row
 * held is dropped; one with the same revision changes nothing, so a replay does not re-render.
 * `deleted` removes the row. Returns the same map when the event changes nothing.
 */
export function applyCommandChildrenEvent(
  state: CommandChildrenState,
  event: ChildSummaryStreamEvent,
): CommandChildrenState {
  if (event._tag === "snapshot") {
    return new Map(event.rows.map((row) => [row.threadId, row]));
  }
  if (event._tag === "deleted") {
    if (!state.has(event.threadId)) return state;
    const next = new Map(state);
    next.delete(event.threadId);
    return next;
  }
  const held = state.get(event.row.threadId);
  if (held !== undefined && held.revision >= event.row.revision) return state;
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

/**
 * Folds the pushed frames into the list a reader shows. Nothing is emitted before the first frame,
 * so "still waiting" stays apart from "no children" (an empty list). A frame that leaves the map
 * as it was emits nothing, so a replay does not hand the reader a new array.
 */
export function foldCommandChildren<E, R>(
  events: Stream.Stream<ChildSummaryStreamEvent, E, R>,
): Stream.Stream<ReadonlyArray<ChildSummaryListItem>, E, R> {
  return events.pipe(
    Stream.scan(() => EMPTY_COMMAND_CHILDREN, applyCommandChildrenEvent),
    Stream.filter((state) => state !== EMPTY_COMMAND_CHILDREN),
    Stream.changesWith((left, right) => left === right),
    Stream.map(commandChildrenList),
  );
}
