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
