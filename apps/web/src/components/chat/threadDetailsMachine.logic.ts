export interface MachineRowsInput {
  /** The computer this session runs on, as the environment list names it. */
  readonly environment: { readonly label: string; readonly isPrimary: boolean } | null;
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

/** Across computers the row names the other one; on this one it says 本机. */
export function computerValue(environment: MachineRowsInput["environment"]): string {
  if (environment === null || environment.isPrimary) return "本机";
  return environment.label.trim() === "" ? "另一台电脑" : environment.label.trim();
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
    { id: "computer", label: "电脑", value: computerValue(input.environment) },
    {
      id: "worktree",
      label: "工作树",
      value: worktree.value,
      ...(worktree.title === undefined ? {} : { title: worktree.title }),
    },
  ];
}
