import { DEFAULT_PIPELINE_REPOS, parsePipelineRepo } from "@t3tools/contracts/settings";

/** The repository that stays on `pipeline/` branches and is not marked 「本机做」. */
export const DEFAULT_REPO = DEFAULT_PIPELINE_REPOS[0];

/** Tells the old engine to leave an issue that this pipeline claimed from another repository. */
export const LOCAL_LABEL = "本机做";

export const parseRepo = parsePipelineRepo;

export const isDefaultRepo = (slug: string): boolean => slug === DEFAULT_REPO;

/**
 * The branch name derives from the repository and issue alone: the issue title can be
 * edited after the first attempt, a machine that takes the work over must reopen the
 * same branch without ever having seen that title, and repeating the derivation on any
 * machine must name the same branch.
 */
export const worktreeBranch = (repository: string, issueNumber: number): string =>
  `${isDefaultRepo(repository) ? "pipeline" : "local"}/${issueNumber}`;

const SUBTASK_ID = /^[a-z0-9-]{1,40}$/;

/**
 * Remote branch of one subtask: `<root branch>.<taskId>`, one per subtask so siblings never
 * share a ref. Throws when taskId is not `[a-z0-9-]{1,40}`; `.` keeps it off legacy `-slug` names.
 */
export const subtaskBranch = (repository: string, issueNumber: number, taskId: string): string => {
  if (!SUBTASK_ID.test(taskId)) {
    throw new Error(`invalid subtask taskId: ${JSON.stringify(taskId)}`);
  }
  return `${worktreeBranch(repository, issueNumber)}.${taskId}`;
};

/**
 * A branch this pipeline owns for the issue: the deterministic name or a legacy
 * `<prefix>/<issue>-<slug>` name from before the title was dropped. `<issue>-`
 * pins the boundary so issue 5 does not match issue 50.
 */
export const isWorktreeBranch = (
  repository: string,
  issueNumber: number,
  branch: string,
): boolean => {
  const prefix = `${isDefaultRepo(repository) ? "pipeline" : "local"}/${issueNumber}`;
  return branch === prefix || branch.startsWith(`${prefix}-`);
};

/**
 * A checked-out or surviving legacy slug branch keeps the work so in-flight runs
 * never lose commits to a rename; exact beats legacy when both exist. Among
 * several legacy names a checkout wins over a local branch, a local branch over
 * a remote-only one, since each tier closer to the machine can hold unpushed work.
 */
export const resolveWorktreeBranch = (
  repository: string,
  issueNumber: number,
  input: {
    readonly checkedOut: ReadonlyArray<string>;
    readonly local: ReadonlyArray<string>;
    readonly remote: ReadonlyArray<string>;
  },
): string => {
  const exact = worktreeBranch(repository, issueNumber);
  const byTier = [input.checkedOut, input.local, input.remote].map((branches) =>
    branches.filter((branch) => isWorktreeBranch(repository, issueNumber, branch)),
  );
  if (byTier.some((tier) => tier.includes(exact))) return exact;
  for (const tier of byTier) {
    const legacy = tier.filter((branch) => branch !== exact).sort()[0];
    if (legacy !== undefined) return legacy;
  }
  return exact;
};
