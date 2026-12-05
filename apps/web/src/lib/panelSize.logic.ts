/** A stored panel size is usable only as a positive finite number. */
export function readStoredPanelSize(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
