import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";

import { COMMANDER_ASSIST_STEPS, COMMANDER_DISPATCH_ROLES } from "./CommanderSettings.logic";
import { multiEnvironmentControlsVisible } from "./settingsScopeAxis";

/**
 * Groups that only matter once the user reaches for worktrees or the commander. With one computer
 * and every value at its default they fold into a single row; a second computer, a changed value,
 * or a search that lands inside them shows them as before.
 */
export function shouldFoldUnusedSettings(input: {
  readonly environments: Parameters<typeof multiEnvironmentControlsVisible>[0];
  readonly changedFromDefault: boolean;
  readonly searchTargetId: string | null;
  readonly targetIds: ReadonlyArray<string>;
}): boolean {
  if (multiEnvironmentControlsVisible(input.environments)) return false;
  if (input.changedFromDefault) return false;
  return input.searchTargetId === null || !input.targetIds.includes(input.searchTargetId);
}

/** Search jumps and old links name these anchors; every one must open the fold before it mounts. */
export const WORKTREE_FOLD_TARGET_IDS: ReadonlyArray<string> = [
  "worktree-creation",
  "worktree-branches",
  "storage-worktrees",
  "storage-worktrees-location",
  "start-from-origin",
  "worktree-submodules",
  "worktree-branch-naming",
];

export const COMMANDER_FOLD_TARGET_IDS: ReadonlyArray<string> = [
  "commander",
  ...COMMANDER_DISPATCH_ROLES.map((role) => role.id),
  "commander-dispatch-concurrency-limit",
  ...COMMANDER_ASSIST_STEPS.map((step) => step.id),
];

type WorktreeSettingsSnapshot = Pick<
  ServerSettings,
  | "worktreesDirectory"
  | "newWorktreesStartFromOrigin"
  | "worktreeSubmodules"
  | "branchNamingMode"
  | "branchNamePrefix"
  | "branchNameInstructions"
  | "storageCleanup"
  | "worktreeCleanup"
  | "projectSettingsOverrides"
>;

const WORKTREE_PROJECT_OVERRIDE_KEYS = [
  "worktreeCleanup",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
] as const;

/** Whether any setting shown in the worktree group differs from its built-in default. */
export function worktreeSettingsChanged(settings: WorktreeSettingsSnapshot): boolean {
  const defaults = DEFAULT_SERVER_SETTINGS;
  if (
    settings.worktreesDirectory !== defaults.worktreesDirectory ||
    settings.newWorktreesStartFromOrigin !== defaults.newWorktreesStartFromOrigin ||
    settings.worktreeSubmodules !== defaults.worktreeSubmodules ||
    settings.branchNamingMode !== defaults.branchNamingMode ||
    settings.branchNamePrefix !== defaults.branchNamePrefix ||
    settings.branchNameInstructions !== defaults.branchNameInstructions
  ) {
    return true;
  }
  const rules = resolveWorktreeCleanup(settings as ServerSettings, null);
  const defaultRules = resolveWorktreeCleanup(defaults, null);
  if (
    (Object.keys(defaultRules) as Array<keyof typeof defaultRules>).some(
      (key) => rules[key] !== defaultRules[key],
    )
  ) {
    return true;
  }
  // A project can override these while the computer-wide values stay at default.
  return Object.values(settings.projectSettingsOverrides).some((override) =>
    WORKTREE_PROJECT_OVERRIDE_KEYS.some((key) => override[key] !== undefined),
  );
}
