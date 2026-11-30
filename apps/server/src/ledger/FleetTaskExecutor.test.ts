import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as FleetTaskExecutor from "./FleetTaskExecutor.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { SessionOpener } from "../pipeline/sessionOpening.ts";
import {
  FakeWorktreeError,
  fakeWorktreeDriverLayer,
  makeFakeWorktreeGit,
  type FakeWorktreeGit,
} from "../pipeline/worktreeGit.testkit.ts";

const assignment = {
  coordinator: "coordinator",
  value: {
    repo: "example/one",
    issue: 7,
    taskId: "subtask-a",
    parentTaskId: "root",
    attempt: 2,
    fencing: "2",
    leaseUntil: "2999-01-01T00:00:00.000Z",
    spec: {
      title: "Fix the parser",
      message: "Make the parser accept UTF-16",
      modelSelection: { instanceId: ProviderInstanceId.make("instance-1"), model: "model-1" },
    },
  },
} as const;

const threadId = "fleet:example/one:7:subtask-a:a2";
const branch = "local/7.subtask-a";
const rootBranch = "local/7";

interface PickupEvent {
  readonly kind: "track" | "worktree" | "open";
  readonly threadId?: string;
  readonly subtask?: boolean;
  readonly session?: {
    readonly threadId: string;
    readonly branch: string;
    readonly worktreePath: string;
    readonly text: string;
  };
}

const project = {
  id: "project-1",
  workspaceRoot: "/repo",
  repositoryIdentity: { owner: "example", name: "one" },
  defaultModelSelection: null,
};

const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
  listPage: () => Effect.succeed({ projects: [project], nextCursor: null }),
} as unknown as ProjectService.ProjectService["Service"]);

const reporterLayer = (events: Array<PickupEvent>) =>
  Layer.succeed(FleetSummaryReporter.FleetSummaryReporter, {
    trackTask: (id: ThreadId, _claim: unknown, options?: { readonly subtask?: boolean }) =>
      Effect.sync(() => {
        events.push({ kind: "track", threadId: id, subtask: options?.subtask ?? false });
      }),
    trackAdhoc: () => Effect.void,
    reportStatus: () => Effect.succeed("untracked" as const),
    untrack: () => Effect.void,
    handle: () => Effect.void,
    start: () => Effect.void,
  } as unknown as FleetSummaryReporter.FleetSummaryReporter["Service"]);

const openerLayer = (events: Array<PickupEvent>) =>
  Layer.succeed(
    SessionOpener,
    SessionOpener.of({
      open: (session) =>
        Effect.sync(() => {
          events.push({
            kind: "open",
            session: {
              threadId: session.threadId,
              branch: session.branch,
              worktreePath: session.worktreePath,
              text: session.text,
            },
          });
        }),
    }),
  );

/** The worktree Git surface of the testkit, with creation recorded into the shared event log. */
const gitLayer = (fake: FakeWorktreeGit, events: Array<PickupEvent>) =>
  Layer.succeed(GitWorkflowService.GitWorkflowService, {
    fetchWorktreeBaseCommit: (input: { readonly refName: string }) => {
      if (fake.unreadable.has(input.refName)) {
        return Effect.fail(new FakeWorktreeError({ detail: "remote read failed" }));
      }
      if (fake.headMissing.has(input.refName)) return Effect.succeed(null);
      const pushed = fake.remoteHeads.get(input.refName);
      if (input.refName === "main" && pushed === undefined) {
        return Effect.succeed({ commitSha: "base", remoteRefName: "origin/main" });
      }
      return pushed === undefined
        ? Effect.succeed(null)
        : Effect.succeed({ commitSha: pushed, remoteRefName: `origin/${input.refName}` });
    },
    createWorktree: (input: { readonly refName: string; readonly newRefName?: string }) => {
      const name = input.newRefName ?? input.refName;
      const path = `/worktrees/${name}`;
      fake.branches.add(name);
      fake.checkouts.set(name, { path, prunable: false });
      events.push({ kind: "worktree" });
      return Effect.succeed({ worktree: { path, refName: name } });
    },
    listLocalBranchNames: () => Effect.succeed([...fake.branches]),
  } as unknown as GitWorkflowService.GitWorkflowService["Service"]);

// Sqlite is merged into the output so the test body reads rows with the same client.
const executorLayer = (filename: string, events: Array<PickupEvent>, fake: FakeWorktreeGit) =>
  FleetTaskExecutor.layer.pipe(
    Layer.provideMerge(reporterLayer(events)),
    Layer.provideMerge(openerLayer(events)),
    Layer.provideMerge(projectsLayer),
    Layer.provideMerge(gitLayer(fake, events)),
    Layer.provideMerge(fakeWorktreeDriverLayer(fake)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );

/** A task branch nobody pushed yet, based on the root branch head. */
const unpushedFixture = () => {
  const fake = makeFakeWorktreeGit();
  fake.remoteHeads.set(rootBranch, "c02f4d147eac462e561f60c47c7d1b1e222acb89");
  return fake;
};

/** The task branch pushed already: re-preparation finds its checkout ancestor-clean and reuses it. */
const pushedFixture = () => {
  const fake = unpushedFixture();
  const sha = "e02f4d147eac462e561f60c47c7d1b1e222acb89";
  fake.remoteHeads.set(branch, sha);
  fake.localShas.set(branch, sha);
  return fake;
};

it.effect(
  "an accepted pickup tracks with the subtask marker, prepares the worktree, then opens once",
  () =>
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const fake = unpushedFixture();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        yield* executor.poll();

        const kinds = events.map((event) => event.kind);
        expect(kinds).toEqual(["track", "worktree", "open"]);
        expect(events[0]).toMatchObject({ kind: "track", threadId, subtask: true });
        const opened = events[2]?.session;
        expect(opened?.threadId).toBe(threadId);
        expect(opened?.branch).toBe(branch);
        expect(opened?.worktreePath).toBe(`/worktrees/${branch}`);
        expect(opened?.text).toContain("Make the parser accept UTF-16");
        expect(opened?.text).toContain(branch);
        // The fixed branch instructions come first; the task message ends the prompt.
        expect(opened?.text?.indexOf("git push")).toBeLessThan(
          opened?.text?.indexOf("Make the parser accept UTF-16") ?? 0,
        );

        const rows = yield* FleetTaskPickups.list(sql);
        expect(rows[0]).toMatchObject({ phase: "opened", threadId });
      }).pipe(Effect.provide(executorLayer(":memory:", events, fake)));
    }),
);

it.effect("a restart picks up an accepted row and opens its session exactly once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectory({ prefix: "fleet-executor-" });
    const filename = path.join(directory, "ledger.sqlite");
    const fake = unpushedFixture();

    // First incarnation records the assignment and dies before picking it up.
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

    // The rebuilt service picks the row up; repeated polls never open it twice.
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      yield* executor.poll();
    }).pipe(Effect.provide(executorLayer(filename, events, fake)));
    expect(events.filter((event) => event.kind === "open")).toHaveLength(1);

    yield* fs.remove(directory, { recursive: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an opened row is never picked up again", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = pushedFixture();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      yield* executor.poll();
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "open")).toHaveLength(1);
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake)));
  }),
);

it.effect("a diverged worktree counts a try with its reason and never opens a session", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    // Local work on a branch the remote has never seen diverges in reject mode.
    fake.branches.add(branch);
    fake.localShas.set(branch, "b02f4d147eac462e561f60c47c7d1b1e222acb89");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();

      expect(events.filter((event) => event.kind === "open")).toHaveLength(0);
      const rows = yield* FleetTaskPickups.list(sql);
      expect(rows[0]).toMatchObject({ phase: "accepted", tries: 1, reason: "diverged" });

      yield* executor.poll();
      const after = yield* FleetTaskPickups.list(sql);
      expect(after[0]).toMatchObject({ tries: 2 });
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake)));
  }),
);

const workerExecutorLayer = (polls: Ref.Ref<number>) =>
  Layer.mergeAll(
    Layer.succeed(FleetTaskExecutor.FleetTaskExecutor, {
      poll: () => Ref.update(polls, (count) => count + 1),
    } as unknown as FleetTaskExecutor.FleetTaskExecutor["Service"]),
    Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true }),
  );

it.effect("the polling worker never runs while the redispatch switch is off", () =>
  Effect.gen(function* () {
    const polls = yield* Ref.make(0);
    const deps = Layer.mergeAll(
      Layer.succeed(FleetTaskExecutor.FleetTaskExecutor, {
        poll: () => Ref.update(polls, (count) => count + 1),
      } as unknown as FleetTaskExecutor.FleetTaskExecutor["Service"]),
      Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: false }),
    );
    yield* Layer.build(FleetTaskExecutor.layerWorker.pipe(Layer.provide(deps)));
    yield* TestClock.adjust("61 seconds");
    expect(yield* Ref.get(polls)).toBe(0);
  }),
);

it.effect("the polling worker polls at the configured interval while the switch is on", () =>
  Effect.gen(function* () {
    const polls = yield* Ref.make(0);
    yield* Layer.build(
      FleetTaskExecutor.layerWorker.pipe(Layer.provide(workerExecutorLayer(polls))),
    );
    yield* TestClock.adjust("11 seconds");
    expect(yield* Ref.get(polls)).toBe(1);
    // Ten more seconds crosses exactly one interval tick.
    yield* TestClock.adjust("10 seconds");
    expect(yield* Ref.get(polls)).toBe(2);
    // No poll runs faster than the interval: just before the next tick nothing new ran.
    yield* TestClock.adjust("8 seconds");
    expect(yield* Ref.get(polls)).toBe(2);
  }),
);
