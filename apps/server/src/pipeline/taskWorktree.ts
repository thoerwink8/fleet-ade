import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export type WorktreeCheckout = { readonly path: string; readonly prunable: boolean };

export const parseWorktreeCheckouts = (
  porcelain: string,
): ReadonlyMap<string, WorktreeCheckout> => {
  const paths = new Map<string, WorktreeCheckout>();
  for (const record of porcelain.split("\0\0")) {
    const fields = record.split("\0");
    const worktree = fields
      .find((field) => field.startsWith("worktree "))
      ?.slice("worktree ".length);
    const branch = fields
      .find((field) => field.startsWith("branch refs/heads/"))
      ?.slice("branch refs/heads/".length);
    if (
      worktree !== undefined &&
      worktree.length > 0 &&
      branch !== undefined &&
      branch.length > 0
    ) {
      paths.set(branch, {
        path: worktree,
        prunable: fields.some((field) => field.startsWith("prunable")),
      });
    }
  }
  return paths;
};

export const prepareTaskWorktree = Effect.fn("taskWorktree.prepare")(function* <E, R>(
  git: GitWorkflowService.GitWorkflowService["Service"],
  driver: GitVcsDriver.GitVcsDriver["Service"],
  input: {
    readonly cwd: string;
    readonly branch: string;
    readonly existing: ReadonlyArray<string>;
    readonly remoteBranches: ReadonlyArray<string>;
    readonly checkouts: ReadonlyMap<string, WorktreeCheckout>;
    readonly divergence: "keep" | "reject";
    /** Reject mode only: the `<prefix>/<issue>` branch to fall back to when the task branch was never pushed. */
    readonly rootBranch?: string | null;
    readonly onRemoteReadable: Effect.Effect<void, E, R>;
  },
) {
  const { cwd, branch, existing, remoteBranches, checkouts } = input;
  const occupied = checkouts.get(branch);
  if (occupied !== undefined && !occupied.prunable && input.divergence === "keep") {
    return { kind: "reused" as const, path: occupied.path };
  }
  if (occupied !== undefined) {
    yield* driver
      .execute({
        operation: "DispatchSession.removeStaleWorktree",
        cwd,
        args: ["worktree", "remove", "--force", occupied.path],
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
  }
  const remoteHeadExit = yield* git
    .fetchWorktreeBaseCommit({ cwd, refName: branch })
    .pipe(Effect.exit);
  if (
    Exit.isFailure(remoteHeadExit) ||
    (remoteHeadExit.value === null && remoteBranches.includes(branch))
  ) {
    return { kind: "unreadable" as const };
  }
  yield* input.onRemoteReadable;
  const remoteHead = remoteHeadExit.value;
  let rejectBase: { readonly commitSha: string; readonly remoteRefName: string } | null =
    remoteHead;
  if (input.divergence === "reject") {
    if (remoteHead === null) {
      // The task branch was never pushed: fall back to the root branch, then main.
      // A candidate that is listed but unreadable fails closed rather than falling further.
      const candidates = [input.rootBranch ?? null, "main"].filter(
        (name): name is string => name !== null && name !== branch,
      );
      for (const name of candidates) {
        const exit = yield* git.fetchWorktreeBaseCommit({ cwd, refName: name }).pipe(Effect.exit);
        if (Exit.isFailure(exit)) return { kind: "unreadable" as const };
        if (exit.value === null) {
          if (remoteBranches.includes(name)) return { kind: "unreadable" as const };
          continue;
        }
        rejectBase = exit.value;
        break;
      }
      if (rejectBase === null) return { kind: "unreadable" as const };
      // Local work on a branch the remote has never seen is not a baseline.
      if (existing.includes(branch) && occupied === undefined) {
        return { kind: "diverged" as const };
      }
    }
    if (occupied !== undefined && !occupied.prunable && rejectBase !== null) {
      const head = yield* driver
        .execute({
          operation: "DispatchSession.occupiedCheckoutHead",
          cwd,
          args: ["rev-parse", "--verify", `refs/heads/${branch}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const sha = head !== null && head.exitCode === 0 ? head.stdout.trim() : "";
      const inChain =
        sha.length > 0
          ? yield* driver
              .execute({
                operation: "DispatchSession.occupiedCheckoutAncestor",
                cwd,
                args: ["merge-base", "--is-ancestor", sha, rejectBase.commitSha],
                allowNonZeroExit: true,
              })
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      if (inChain === null || inChain.exitCode !== 0) return { kind: "diverged" as const };
      return { kind: "reused" as const, path: occupied.path };
    }
  }
  if (existing.includes(branch)) {
    if (remoteHead !== null) {
      const localSha = yield* driver
        .execute({
          operation: "DispatchSession.localBranchHead",
          cwd,
          args: ["rev-parse", "--verify", `refs/heads/${branch}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const ancestor = yield* driver
        .execute({
          operation: "DispatchSession.localBranchAncestor",
          cwd,
          args: [
            "merge-base",
            "--is-ancestor",
            localSha?.stdout.trim() ?? "",
            remoteHead.commitSha,
          ],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (
        input.divergence === "reject" &&
        (localSha === null ||
          localSha.exitCode !== 0 ||
          ancestor === null ||
          ancestor.exitCode !== 0)
      ) {
        return { kind: "diverged" as const };
      }
      if (
        ancestor !== null &&
        ancestor.exitCode === 0 &&
        localSha !== null &&
        localSha.stdout.trim() !== remoteHead.commitSha
      ) {
        yield* driver
          .execute({
            operation: "DispatchSession.advanceStaleBranch",
            cwd,
            args: ["branch", "--force", "--", branch, remoteHead.commitSha],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
      }
    }
    const created = yield* git
      .createWorktree({ cwd, refName: branch, path: null })
      .pipe(Effect.exit);
    if (Exit.isFailure(created))
      return { kind: "failed" as const, reason: "worktree was not created" };
    return { kind: "created" as const, path: created.value.worktree.path };
  }
  const base =
    rejectBase ??
    (yield* git
      .fetchWorktreeBaseCommit({ cwd, refName: "main" })
      .pipe(Effect.orElseSucceed(() => null)));
  if (base === null) return { kind: "failed" as const, reason: "remote base main is unavailable" };
  const created = yield* git
    .createWorktree({
      cwd,
      refName: base.commitSha,
      newRefName: branch,
      baseRefName: `refs/remotes/${base.remoteRefName}`,
      path: null,
    })
    .pipe(Effect.exit);
  if (Exit.isFailure(created))
    return { kind: "failed" as const, reason: "worktree was not created" };
  return { kind: "created" as const, path: created.value.worktree.path };
});
