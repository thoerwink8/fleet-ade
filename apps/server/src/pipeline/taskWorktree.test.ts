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
});
