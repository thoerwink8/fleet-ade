/** The session overview column holds four zones, top to bottom. 2026-11-30 decision, item 4. */
export const THREAD_DETAILS_ZONE_ORDER = ["tasks", "changes", "context", "machine"] as const;

export type ThreadDetailsZoneId = (typeof THREAD_DETAILS_ZONE_ORDER)[number];

/** The zones that have something to show, in column order. */
export function resolveThreadDetailsZones(
  show: Readonly<Record<ThreadDetailsZoneId, boolean>>,
): ThreadDetailsZoneId[] {
  return THREAD_DETAILS_ZONE_ORDER.filter((zone) => show[zone]);
}
