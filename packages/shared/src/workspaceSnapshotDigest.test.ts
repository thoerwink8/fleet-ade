import { describe, expect, it } from "vite-plus/test";
import type { ServerProviderWorkspaceSnapshot } from "@t3tools/contracts";

import {
  WORKSPACE_SNAPSHOT_FORMAT_VERSION,
  workspaceSnapshotDigest,
} from "./workspaceSnapshotDigest.ts";

const snapshot = (
  patch: Partial<ServerProviderWorkspaceSnapshot> = {},
): ServerProviderWorkspaceSnapshot => ({
  cwd: "/repo",
  checkedAt: "2026-10-25T00:00:00.000Z",
  slashCommands: [{ name: "compact", description: "Shorter" }],
  skills: [
    {
      name: "finalize",
      description: "Ship the change",
      path: "/repo/.claude/skills/finalize/SKILL.md",
      enabled: true,
      scope: "project",
    },
  ],
  ...patch,
});

describe("workspaceSnapshotDigest", () => {
  it("ignores checkedAt and key order, and follows the snapshot format version", () => {
    const original = snapshot();
    const restamped = snapshot({ checkedAt: "2026-10-25T00:09:00.000Z" });
    const reordered = {
      skills: original.skills,
      slashCommands: original.slashCommands,
      cwd: original.cwd,
      checkedAt: "2026-11-01T00:00:00.000Z",
    } as ServerProviderWorkspaceSnapshot;
    expect(workspaceSnapshotDigest([restamped])).toBe(workspaceSnapshotDigest([original]));
    expect(workspaceSnapshotDigest([reordered])).toBe(workspaceSnapshotDigest([original]));
    expect(workspaceSnapshotDigest([original], WORKSPACE_SNAPSHOT_FORMAT_VERSION)).not.toBe(
      workspaceSnapshotDigest([original], WORKSPACE_SNAPSHOT_FORMAT_VERSION + 1),
    );
  });

  it("changes when a skill's contents change or the skill is removed", () => {
    const original = snapshot();
    const edited = snapshot({
      skills: [{ ...original.skills[0]!, description: "Ship a different change" }],
    });
    const removed = snapshot({ skills: [] });
    const digest = workspaceSnapshotDigest([original]);
    expect(workspaceSnapshotDigest([edited])).not.toBe(digest);
    expect(workspaceSnapshotDigest([removed])).not.toBe(digest);
    expect(workspaceSnapshotDigest([removed])).not.toBe(workspaceSnapshotDigest([edited]));
  });
});
