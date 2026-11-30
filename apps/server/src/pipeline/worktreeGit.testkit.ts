import { type VcsCreateWorktreeInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export interface FakeWorktreeGit {
  readonly branches: Set<string>;
  /** branch → checkout; prunable means the directory is gone but the registration remains. */
  readonly checkouts: Map<string, { readonly path: string; readonly prunable: boolean }>;
  /** branch → pushed head sha; a branch absent here was never pushed. */
  readonly remoteHeads: Map<string, string>;
  /** branch → local head sha; drives rev-parse. */
  readonly localShas: Map<string, string>;
  /** "a,b" pairs where a is an ancestor of b; drives merge-base. */
  readonly ancestorPairs: Set<string>;
  /** every branch --force call, in order. */
  readonly forceAdvances: Array<{ readonly branch: string; readonly sha: string }>;
  /** branches whose remote-head read fails instead of answering. */
  readonly unreadable: Set<string>;
  /** branches ls-remote lists but whose head read answers null, as a driver without a matching remote does. */
  readonly headMissing: Set<string>;
  /** every git command the driver was asked to run, in order. */
  readonly commands: Array<{
    readonly operation: string;
    readonly args: ReadonlyArray<string>;
  }>;
  readonly creations: Array<{
    readonly refName: string;
    readonly newRefName?: string;
    readonly baseRefName?: string;
  }>;
}

export class FakeWorktreeError extends Schema.TaggedError<FakeWorktreeError>()(
  "FakeWorktreeError",
  {
    detail: Schema.String,
  },
) {}

export const makeFakeWorktreeGit = (): FakeWorktreeGit => ({
  branches: new Set(),
  checkouts: new Map(),
  remoteHeads: new Map(),
  localShas: new Map(),
  ancestorPairs: new Set(),
  forceAdvances: [],
  unreadable: new Set(),
  headMissing: new Set(),
  commands: [],
  creations: [],
});

export const fakeWorktreeGitLayer = (
  fake: FakeWorktreeGit,
  created: Ref.Ref<ReadonlyArray<string>>,
) =>
  Layer.succeed(GitWorkflowService.GitWorkflowService, {
    fetchWorktreeBaseCommit: (input: { readonly refName: string }) => {
      const pushed = fake.remoteHeads.get(input.refName);
      if (fake.unreadable.has(input.refName)) {
        return Effect.fail(new FakeWorktreeError({ detail: "remote read failed" }));
      }
      if (fake.headMissing.has(input.refName)) return Effect.succeed(null);
      if (input.refName === "main") {
        return Effect.succeed({ commitSha: "base", remoteRefName: "origin/main" });
      }
      return pushed === undefined
        ? Effect.succeed(null)
        : Effect.succeed({ commitSha: pushed, remoteRefName: `origin/${input.refName}` });
    },
    createWorktree: (input: VcsCreateWorktreeInput) => {
      const branch = input.newRefName ?? input.refName;
      const path = `/worktrees/${branch}`;
      if (input.newRefName !== undefined && fake.branches.has(input.newRefName)) {
        return Effect.fail(
          new FakeWorktreeError({
            detail: `fatal: a branch named '${input.newRefName}' already exists`,
          }),
        );
      }
      const checkedOut = fake.checkouts.get(branch);
      if (checkedOut !== undefined) {
        return Effect.fail(
          new FakeWorktreeError({
            detail: `fatal: '${branch}' is already used by worktree at '${checkedOut.path}'`,
          }),
        );
      }
      fake.branches.add(branch);
      fake.checkouts.set(branch, { path, prunable: false });
      fake.creations.push({
        refName: input.refName,
        ...(input.newRefName === undefined ? {} : { newRefName: input.newRefName }),
        ...(input.baseRefName === undefined ? {} : { baseRefName: input.baseRefName }),
      });
      return Ref.update(created, (current) => [...current, branch]).pipe(
        Effect.as({ worktree: { path, refName: branch } }),
      );
    },
    listLocalBranchNames: () => Effect.succeed([...fake.branches]),
  } as unknown as GitWorkflowService.GitWorkflowService["Service"]);

export const fakeWorktreeDriverLayer = (fake: FakeWorktreeGit) =>
  Layer.succeed(GitVcsDriver.GitVcsDriver, {
    execute: (entry: { readonly operation: string; readonly args: ReadonlyArray<string> }) => {
      const args = entry.args;
      fake.commands.push({ operation: entry.operation, args: [...args] });
      if (args[0] === "worktree" && args[1] === "list") {
        const records = [...fake.checkouts.entries()]
          .map(
            ([branch, checkout]) =>
              `worktree ${checkout.path}\0head 0000000000000000000000000000000000000000\0branch refs/heads/${branch}\0` +
              (checkout.prunable ? "prunable gitdir file points to non-existent location\0" : ""),
          )
          .join("\0");
        return Effect.succeed({
          exitCode: 0,
          stdout: `${records}\0`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        const target = args[args.length - 1];
        for (const [branch, checkout] of fake.checkouts) {
          if (checkout.path === target) fake.checkouts.delete(branch);
        }
        return Effect.succeed({
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (args[0] === "ls-remote" && args[1] === "--heads") {
        const rows = [...fake.remoteHeads.entries()]
          .map(([branch, sha]) => `${sha}\trefs/heads/${branch}`)
          .join("\n");
        return Effect.succeed({
          exitCode: 0,
          stdout: rows.length === 0 ? "" : `${rows}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = (args[2] ?? "").replace(/^refs\/heads\//, "");
        const sha = fake.localShas.get(ref);
        return Effect.succeed({
          exitCode: sha === undefined ? 128 : 0,
          stdout: sha === undefined ? "" : `${sha}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        const pair = `${args[2]},${args[3]}`;
        return Effect.succeed({
          exitCode: fake.ancestorPairs.has(pair) || args[2] === args[3] ? 0 : 1,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      if (args[0] === "branch" && args[1] === "--force") {
        const branch = args[3] ?? "";
        const sha = args[4] ?? "";
        fake.forceAdvances.push({ branch, sha });
        if (sha.length > 0) fake.localShas.set(branch, sha);
        return Effect.succeed({
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      }
      return Effect.succeed({
        exitCode: 0,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    },
  } as unknown as GitVcsDriver.GitVcsDriver["Service"]);
