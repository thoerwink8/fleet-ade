import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { prepareTaskWorktree } from "./taskWorktree.ts";

const root = "pipeline/5";
const branch = "pipeline/5.task";
const identity = ["-c", "user.email=t@t", "-c", "user.name=t"];

const layer = GitWorkflowService.layer.pipe(
  Layer.provide(
    Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
    }),
  ),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-worktree-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("prepareTaskWorktree on real git", () => {
  it.live(
    "builds the tree on the root head and refuses a stale attempt's non-fast-forward push",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-origin-" });
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // GitManager is mocked here; worktree creation goes straight to the real driver.
        const git = {
          ...workflow,
          createWorktree: (input) => driver.createWorktree(input),
        } as typeof workflow;
        const run = (cwd: string, args: ReadonlyArray<string>) =>
          driver
            .execute({ operation: "test.git", cwd, args: [...args] })
            .pipe(Effect.map((out) => out.stdout.trim()));
        const bare = `${base}/origin.git`;
        const oldAttempt = `${base}/old`;
        const project = `${base}/project`;
        yield* run(base, ["init", "--bare", "-b", "main", "origin.git"]);
        yield* run(base, ["clone", bare, "old"]);
        yield* run(oldAttempt, [...identity, "commit", "--allow-empty", "-m", "init"]);
        yield* run(oldAttempt, ["push", "origin", "HEAD:main"]);
        yield* run(oldAttempt, ["checkout", "-b", root]);
        yield* run(oldAttempt, [...identity, "commit", "--allow-empty", "-m", "root work"]);
        yield* run(oldAttempt, ["push", "origin", root]);
        // The old attempt leaves an unpushed commit on the task branch.
        yield* run(oldAttempt, ["checkout", "-b", branch]);
        yield* run(oldAttempt, [...identity, "commit", "--allow-empty", "-m", "unpushed attempt"]);
        yield* run(base, ["clone", bare, "project"]);
        const rootHead = yield* run(project, ["rev-parse", `origin/${root}`]);

        const listed = yield* run(project, ["ls-remote", "--heads", "origin"]);
        const remoteBranches = listed
          .split("\n")
          .map((line) => /[0-9a-f]+\trefs\/heads\/(.+)$/.exec(line)?.[1])
          .filter((name): name is string => name !== undefined);
        const result = yield* prepareTaskWorktree(git, driver, {
          cwd: project,
          branch,
          existing: [],
          remoteBranches,
          checkouts: new Map(),
          divergence: "reject",
          rootBranch: root,
          onRemoteReadable: Effect.void,
        });
        assert.strictEqual(result.kind, "created");
        if (result.kind !== "created") return;
        assert.strictEqual(yield* run(result.path, ["rev-parse", "HEAD"]), rootHead);

        yield* run(result.path, [...identity, "commit", "--allow-empty", "-m", "new attempt"]);
        yield* run(result.path, ["push", "origin", branch]);
        const stale = yield* driver.execute({
          operation: "test.stalePush",
          cwd: oldAttempt,
          args: ["push", "origin", branch],
          allowNonZeroExit: true,
        });
        assert.notStrictEqual(stale.exitCode, 0);
        assert.include(stale.stderr, "rejected");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layer, NodeServices.layer))),
  );
});
