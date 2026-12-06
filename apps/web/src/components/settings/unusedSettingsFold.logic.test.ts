import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { COMMANDER_ASSIST_STEPS, COMMANDER_DISPATCH_ROLES } from "./CommanderSettings.logic";
import { SETTINGS_SEARCH_ITEMS } from "./settingsSearch";
import {
  COMMANDER_FOLD_TARGET_IDS,
  WORKTREE_FOLD_TARGET_IDS,
  shouldFoldUnusedSettings,
  worktreeSettingsChanged,
} from "./unusedSettingsFold.logic";

const target = (_tag: string, connectionId = "") =>
  ({ entry: { target: { _tag, connectionId } } }) as never;
const primary = target("PrimaryConnectionTarget");
const remote = target("BearerConnectionTarget", "remote:box");

const fold = (overrides: Partial<Parameters<typeof shouldFoldUnusedSettings>[0]> = {}): boolean =>
  shouldFoldUnusedSettings({
    environments: [primary],
    changedFromDefault: false,
    searchTargetId: null,
    targetIds: WORKTREE_FOLD_TARGET_IDS,
    ...overrides,
  });

describe("shouldFoldUnusedSettings", () => {
  it("folds on a single computer with default values", () => {
    expect(fold()).toBe(true);
  });

  it("shows the group once there is a second computer", () => {
    expect(fold({ environments: [primary, remote] })).toBe(false);
    expect(fold({ environments: [remote] })).toBe(false);
  });

  it("shows the group once a value inside differs from its default", () => {
    expect(fold({ changedFromDefault: true })).toBe(false);
  });

  it("opens the group when search jumps to a setting inside it", () => {
    expect(fold({ searchTargetId: "start-from-origin" })).toBe(false);
    expect(fold({ searchTargetId: "storage-worktrees" })).toBe(false);
    expect(fold({ searchTargetId: "some-other-setting" })).toBe(true);
  });
});

describe("worktreeSettingsChanged", () => {
  it("is false for the defaults", () => {
    expect(worktreeSettingsChanged(DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each([
    [
      "start from origin",
      { newWorktreesStartFromOrigin: !DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin },
    ],
    ["location", { worktreesDirectory: "D:/worktrees" }],
    ["branch prefix", { branchNamePrefix: "feat" }],
    ["branch naming", { branchNamingMode: "semantic" as const }],
    ["submodules", { worktreeSubmodules: "none" as const }],
    [
      "cleanup rule",
      {
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: !DEFAULT_SERVER_SETTINGS.storageCleanup.worktreeOnMerge,
        },
      },
    ],
  ])("is true when %s was changed", (_name, patch) => {
    expect(worktreeSettingsChanged({ ...DEFAULT_SERVER_SETTINGS, ...patch })).toBe(true);
  });
});

describe("fold target ids", () => {
  it("cover every commander search item", () => {
    const ids = SETTINGS_SEARCH_ITEMS.filter((item) => item.id.startsWith("commander")).map(
      (item) => ("targetId" in item ? item.targetId : item.id),
    );
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(COMMANDER_FOLD_TARGET_IDS).toContain(id);
    for (const { id } of [...COMMANDER_DISPATCH_ROLES, ...COMMANDER_ASSIST_STEPS]) {
      expect(COMMANDER_FOLD_TARGET_IDS).toContain(id);
    }
  });

  it("cover every worktree search item", () => {
    const ids = SETTINGS_SEARCH_ITEMS.filter(
      (item) =>
        item.to === "/settings/projects" &&
        (item.id.includes("worktree") || item.id === "start-from-origin"),
    ).map((item) => ("targetId" in item ? item.targetId : item.id));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(WORKTREE_FOLD_TARGET_IDS).toContain(id);
  });
});
