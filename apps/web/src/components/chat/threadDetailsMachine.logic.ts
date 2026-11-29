import type { EnvironmentId } from "@t3tools/contracts";

import { resolveEnvironmentOptionLabel } from "../BranchToolbar.logic";

export interface MachineRowsInput {
  /** The computer this session runs on, as the environment list names it; null when not listed. */
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly isPrimary: boolean;
  } | null;
  /** This client is the desktop app, so its primary backend is the very computer in front of you. */
  readonly isDesktop: boolean;
  readonly worktreePath: string | null;
  readonly envMode: "local" | "worktree";
}

export interface MachineRow {
  readonly id: "computer" | "worktree";
  readonly label: string;
  readonly value: string;
  /** Full text for the tooltip when the value is shortened. */
  readonly title?: string;
}

function lastSegment(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index < 0 ? trimmed : trimmed.slice(index + 1);
}

/**
 * The environment picker names a computer the same way. The primary backend is 本机 only in the
 * desktop app; a browser or phone connected to it is looking at another computer, so it gets the
 * computer name, or 主电脑 when the name is only the generic one. Not listed: no guess.
 */
export function computerValue(
  environment: MachineRowsInput["environment"],
  isDesktop: boolean,
): string {
  if (environment === null) return "另一台电脑";
  const label = resolveEnvironmentOptionLabel({
    isPrimary: environment.isPrimary,
    environmentId: environment.environmentId,
    runtimeLabel: environment.label,
  });
  if (environment.isPrimary && label === "本机") return isDesktop ? "本机" : "主电脑";
  return label;
}

export function worktreeValue(input: Pick<MachineRowsInput, "worktreePath" | "envMode">): {
  value: string;
  title?: string;
} {
  if (input.worktreePath !== null) {
    return { value: lastSegment(input.worktreePath), title: input.worktreePath };
  }
  return { value: input.envMode === "worktree" ? "新工作树" : "项目目录" };
}

/** Which computer and which worktree. The branch row is the branch selector, which also switches it. */
export function buildMachineRows(input: MachineRowsInput): MachineRow[] {
  const worktree = worktreeValue(input);
  return [
    { id: "computer", label: "电脑", value: computerValue(input.environment, input.isDesktop) },
    {
      id: "worktree",
      label: "工作树",
      value: worktree.value,
      ...(worktree.title === undefined ? {} : { title: worktree.title }),
    },
  ];
}
