import type { ServerProviderWorkspaceSnapshot } from "@t3tools/contracts";
import { sha256 } from "@noble/hashes/sha2";

/**
 * Bump when the fields a cwd snapshot renders change meaning. Holders of a digest from the
 * previous version then receive a full snapshot on their next refresh.
 */
export const WORKSPACE_SNAPSHOT_FORMAT_VERSION = 1;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) normalized[key] = canonical(record[key]);
    }
    return normalized;
  }
  return value;
}

function sha256Hex16(value: string): string {
  return Array.from(sha256(new TextEncoder().encode(value)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .slice(0, 16);
}

/**
 * Digest of the cwd snapshots a refresh would send. `checkedAt` is left out: every scan
 * stamps a new one. `formatVersion` defaults to the version this build renders.
 */
export function workspaceSnapshotDigest(
  snapshots: ReadonlyArray<ServerProviderWorkspaceSnapshot>,
  formatVersion = WORKSPACE_SNAPSHOT_FORMAT_VERSION,
): string {
  const body = snapshots.map(({ checkedAt: _checkedAt, ...snapshot }) => canonical(snapshot));
  return sha256Hex16(JSON.stringify({ version: formatVersion, snapshots: body }));
}
