import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { prepareTaskWorktree } from "./taskWorktree.ts";
import {
  fakeWorktreeDriverLayer,
  fakeWorktreeGitLayer,
  makeFakeWorktreeGit,
  type FakeWorktreeGit,
} from "./worktreeGit.testkit.ts";

const branch = "pipeline/5.task";
const remote = "e02f4d147eac462e561f60c47c7d1b1e222acb89";
const root = "pipeline/5";
const rootSha = "c02f4d147eac462e561f60c47c7d1b1e222acb89";
const local = "b02f4d147eac462e561f60c47c7d1b1e222acb89";

const fixture = (policy: "keep" | "reject", setup: (fake: FakeWorktreeGit) => void) =>
  Effect.gen(function* () {
    const fake = makeFakeWorktreeGit();
    fake.branches.add(branch);
    fake.remoteHeads.set(branch, remote);
    fake.localShas.set(branch, local);
    setup(fake);
    const created = yield* Ref.make<ReadonlyArray<string>>([]);
    const result = yield* Effect.gen(function* () {
      const git = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      return yield* prepareTaskWorktree(git, driver, {
        cwd: "/repo",
        branch,
        existing: [...fake.branches],
        remoteBranches: [...fake.remoteHeads.keys()],
        checkouts: fake.checkouts,
        divergence: policy,
        rootBranch: root,
        onRemoteReadable: Effect.void,
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(fakeWorktreeGitLayer(fake, created), fakeWorktreeDriverLayer(fake)),
      ),
    );
    return { fake, created, result };
  });

describe("prepareTaskWorktree", () => {
  it.effect("rejects a diverged local branch without changing it or creating a worktree", () =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("reject", () => {});
      assert.deepStrictEqual(result, { kind: "diverged" });
      assert.deepStrictEqual(
        fake.commands.map((command) => command.args),
        [
          ["rev-parse", "--verify", `refs/heads/${branch}`],
          ["merge-base", "--is-ancestor", local, remote],
        ],
      );
      assert.deepStrictEqual(yield* Ref.get(created), []);
      assert.strictEqual(fake.localShas.get(branch), local);
    }),
  );

  it.effect("keeps a diverged local branch in pipeline mode", () =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("keep", () => {});
      assert.deepStrictEqual(result, { kind: "created", path: `/worktrees/${branch}` });
      assert.deepStrictEqual(fake.forceAdvances, []);
      assert.deepStrictEqual(yield* Ref.get(created), [branch]);
    }),
  );

  it.effect.each([
    { name: "read fails", mark: (fake: FakeWorktreeGit) => fake.unreadable.add(branch) },
    { name: "listed head is empty", mark: (fake: FakeWorktreeGit) => fake.headMissing.add(branch) },
  ])("refuses an unreadable remote head: $name", (row) =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("reject", (f) => {
        row.mark(f);
      });
      assert.deepStrictEqual(result, { kind: "unreadable" });
      assert.deepStrictEqual(fake.commands, []);
      assert.deepStrictEqual(yield* Ref.get(created), []);
    }),
  );

  it.effect("fast-forwards a stale local branch before creating its worktree", () =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("reject", (f) => {
        f.ancestorPairs.add(`${local},${remote}`);
      });
      assert.deepStrictEqual(result, { kind: "created", path: `/worktrees/${branch}` });
      assert.deepStrictEqual(
        fake.commands.map((command) => command.args),
        [
          ["rev-parse", "--verify", `refs/heads/${branch}`],
          ["merge-base", "--is-ancestor", local, remote],
          ["branch", "--force", "--", branch, remote],
        ],
      );
      assert.strictEqual(fake.localShas.get(branch), remote);
      assert.deepStrictEqual(yield* Ref.get(created), [branch]);
    }),
  );

  const unpushed = (f: FakeWorktreeGit) => {
    f.branches.delete(branch);
    f.remoteHeads.delete(branch);
    f.localShas.delete(branch);
  };

  it.effect("bases an unpushed task branch on the root branch head", () =>
    Effect.gen(function* () {
      const { fake, result } = yield* fixture("reject", (f) => {
        unpushed(f);
        f.remoteHeads.set(root, rootSha);
      });
      assert.deepStrictEqual(result, { kind: "created", path: `/worktrees/${branch}` });
      assert.deepStrictEqual(fake.creations, [
        { refName: rootSha, newRefName: branch, baseRefName: `refs/remotes/origin/${root}` },
      ]);
    }),
  );

  it.effect("falls back to main when neither task nor root branch was pushed", () =>
    Effect.gen(function* () {
      const { fake, result } = yield* fixture("reject", unpushed);
      assert.deepStrictEqual(result, { kind: "created", path: `/worktrees/${branch}` });
      assert.deepStrictEqual(fake.creations, [
        { refName: "base", newRefName: branch, baseRefName: "refs/remotes/origin/main" },
      ]);
    }),
  );

  it.effect.each([
    { name: "main read fails", mark: (f: FakeWorktreeGit) => f.unreadable.add("main") },
    { name: "main head is empty", mark: (f: FakeWorktreeGit) => f.headMissing.add("main") },
    { name: "root read fails", mark: (f: FakeWorktreeGit) => f.unreadable.add(root) },
    {
      name: "root listed but head is empty",
      mark: (f: FakeWorktreeGit) => {
        f.remoteHeads.set(root, rootSha);
        f.headMissing.add(root);
      },
    },
  ])("returns unreadable when the fallback chain has no readable head: $name", (row) =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("reject", (f) => {
        unpushed(f);
        row.mark(f);
      });
      assert.deepStrictEqual(result, { kind: "unreadable" });
      assert.deepStrictEqual(fake.creations, []);
      assert.deepStrictEqual(yield* Ref.get(created), []);
    }),
  );

  it.effect("keeps main as the only fallback in pipeline mode", () =>
    Effect.gen(function* () {
      const { fake, result } = yield* fixture("keep", (f) => {
        unpushed(f);
        f.remoteHeads.set(root, rootSha);
      });
      assert.deepStrictEqual(result, { kind: "created", path: `/worktrees/${branch}` });
      assert.deepStrictEqual(fake.creations[0]?.refName, "base");
    }),
  );

  it.effect("rejects an occupied checkout whose head is ahead of the remote head", () =>
    Effect.gen(function* () {
      const { fake, created, result } = yield* fixture("reject", (f) => {
        f.checkouts.set(branch, { path: "/occupied", prunable: false });
      });
      assert.deepStrictEqual(result, { kind: "diverged" });
      assert.deepStrictEqual(fake.forceAdvances, []);
      assert.deepStrictEqual(yield* Ref.get(created), []);
    }),
  );

  it.effect("reuses an occupied checkout that sits on the remote head ancestry", () =>
    Effect.gen(function* () {
      const { result } = yield* fixture("reject", (f) => {
        f.checkouts.set(branch, { path: "/occupied", prunable: false });
        f.ancestorPairs.add(`${local},${remote}`);
      });
      assert.deepStrictEqual(result, { kind: "reused", path: "/occupied" });
    }),
  );

  it.effect("reuses an occupied checkout in pipeline mode without reading anything", () =>
    Effect.gen(function* () {
      const { fake, result } = yield* fixture("keep", (f) => {
        f.checkouts.set(branch, { path: "/occupied", prunable: false });
      });
      assert.deepStrictEqual(result, { kind: "reused", path: "/occupied" });
      assert.deepStrictEqual(fake.commands, []);
    }),
  );

  it.effect(
    "rejects a local branch the remote never saw without moving it or building a tree",
    () =>
      Effect.gen(function* () {
        const { fake, created, result } = yield* fixture("reject", (f) => {
          f.remoteHeads.delete(branch);
          f.remoteHeads.set(root, rootSha);
        });
        assert.deepStrictEqual(result, { kind: "diverged" });
        assert.deepStrictEqual(fake.forceAdvances, []);
        assert.strictEqual(fake.localShas.get(branch), local);
        assert.deepStrictEqual(fake.creations, []);
        assert.deepStrictEqual(yield* Ref.get(created), []);
      }),
  );
});
