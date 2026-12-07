import { TurnItemId } from "@t3tools/contracts";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { restoreSnapshotBodies } from "./orchestrationV2DedupedBodies.ts";

function isLocalTimelineRow(
  projection: Pick<OrchestrationV2ThreadProjection, "thread">,
  row: OrchestrationV2ProjectedTurnItem,
): boolean {
  return row.visibility === "local" || row.sourceThreadId === projection.thread.id;
}

export function omitLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection | null {
  let omitted = 0;
  for (const row of projection.visibleTurnItems) {
    if (!isLocalTimelineRow(projection, row)) continue;
    // Require object identity so row restoration reproduces the exact entry.
    if (projection.turnItems[omitted] !== row.item) return null;
    omitted += 1;
  }
  if (omitted === 0) return null;
  return { ...projection, turnItems: projection.turnItems.slice(omitted) };
}

/** Restore marked snapshots before reducers or caches see them. */
export function restoreLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const local = projection.visibleTurnItems
    .filter((row) => isLocalTimelineRow(projection, row))
    .map((row) => row.item);
  if (local.length === 0) return projection;
  return { ...projection, turnItems: [...local, ...projection.turnItems] };
}

/** Undoes both opt-in compactions; bodies carry their own markers, so they need no flag. */
export function boundedSnapshotProjection(snapshot: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly turnItemsOmitLocalVisible?: true | undefined;
}): OrchestrationV2ThreadProjection {
  const restored = restoreSnapshotBodies(
    snapshot.turnItemsOmitLocalVisible === true
      ? restoreLocalVisibleTurnItems(snapshot.projection)
      : snapshot.projection,
  );
  return stampSubagentTurnItems(restored);
}

/** A subagent's own turn item is the timeline row a click reveals. */
function stampSubagentTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  if ((projection.subagents?.length ?? 0) === 0) return projection;
  const turnItemIdBySubagent = new Map<string, string>();
  for (const item of projection.turnItems) {
    if (item.type === "subagent") turnItemIdBySubagent.set(item.subagentId, item.id);
  }
  if (turnItemIdBySubagent.size === 0) return projection;
  let changed = false;
  const subagents = projection.subagents.map((subagent) => {
    const turnItemId = turnItemIdBySubagent.get(subagent.id);
    if (turnItemId === undefined || subagent.turnItemId === turnItemId) return subagent;
    changed = true;
    return { ...subagent, turnItemId: TurnItemId.make(turnItemId) };
  });
  return changed ? { ...projection, subagents } : projection;
}
