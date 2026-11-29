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
 * never lose commits to a rename; exact beats legacy when both exist.
 */
export const resolveWorktreeBranch = (
  repository: string,
  issueNumber: number,
  branches: ReadonlyArray<string>,
): string => {
  const exact = worktreeBranch(repository, issueNumber);
  const matching = branches.filter((branch) => isWorktreeBranch(repository, issueNumber, branch));
  if (matching.includes(exact)) return exact;
  const legacy = matching.filter((branch) => branch !== exact).sort();
  return legacy[0] ?? exact;
};
