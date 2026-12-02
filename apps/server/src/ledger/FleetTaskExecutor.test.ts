import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  CommandId,
  EnvironmentId,
  type FleetTaskStatus,
  MessageId,
  OrchestrationV2ForceStopThreadError,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as FleetTaskExecutor from "./FleetTaskExecutor.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionOpening from "../pipeline/sessionOpening.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { SessionOpener } from "../pipeline/sessionOpening.ts";
import { ChildProcessSpawner } from "effect/process";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  FakeWorktreeError,
  fakeWorktreeDriverLayer,
  makeFakeWorktreeGit,
  type FakeWorktreeGit,
} from "../pipeline/worktreeGit.testkit.ts";

const crashInstanceId = ProviderInstanceId.make("instance-1");
const crashAdapter = {
  instanceId: crashInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for the crash window test"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const crashDatabaseLayer = SqlitePersistence.layerMemory;
const crashHarnessLayer = Layer.mergeAll(
  crashDatabaseLayer,
  ProjectionStore.layer.pipe(Layer.provide(crashDatabaseLayer)),
  EffectOutbox.layer.pipe(Layer.provide(crashDatabaseLayer)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "fleet-executor-crash" },
    ProviderAdapterRegistry.layerFromAdapters([crashAdapter]),
    { databaseLayer: crashDatabaseLayer, runEffectWorker: false },
  ),
);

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
  readonly kind:
    | "track"
    | "trackDurable"
    | "heartbeat"
    | "worktree"
    | "open"
    | "report"
    | "interrupt"
    | "forceStop"
    | "untrack";
  readonly threadId?: string;
  readonly projectId?: string;
  readonly commandId?: string;
  readonly reason?: string;
  readonly subtask?: boolean;
  readonly status?: string;
  readonly coordinator?: string;
  readonly session?: {
    readonly projectId: string;
    readonly threadId: string;
    readonly branch: string;
    readonly worktreePath: string;
    readonly text: string;
  };
}

const project = {
  id: "project-1",
  workspaceRoot: "/repo",
  repositoryIdentity: { owner: "Example", name: "One" },
  defaultModelSelection: null,
};

const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
  listPage: () =>
    Effect.succeed({
      projects: [
        { ...project, id: "other-owner", repositoryIdentity: { owner: "other", name: "one" } },
        { ...project, id: "other-repo", repositoryIdentity: { owner: "example", name: "other" } },
        project,
      ],
      nextCursor: null,
    }),
} as unknown as ProjectService.ProjectService["Service"]);

/** One scripted `reportStatus` outcome; a transport failure fails the effect itself. */
type ReportOutcome = "recorded" | "stale" | "untracked" | "transport-failure";
/** The registrations the fake reporter holds, keyed by thread; tests flip `lost` in place. */
type Leases = Map<string, FleetSummaryReporter.SubtaskLease>;

const reporterLayer = (
  events: Array<PickupEvent>,
  leases: Leases,
  gate?: Deferred.Deferred<void>,
  script?: { outcomes: Array<ReportOutcome>; onReport?: () => Effect.Effect<void> },
  onTrack?: () => Effect.Effect<void>,
) => {
  const outcomes = script === undefined ? undefined : [...script.outcomes];
  return Layer.succeed(FleetSummaryReporter.FleetSummaryReporter, {
    trackTask: (id: ThreadId, _claim: unknown, options?: { readonly subtask?: boolean }) =>
      Effect.sync(() => {
        events.push({ kind: "track", threadId: id, subtask: options?.subtask ?? false });
      }),
    trackTaskDurable: (
      id: ThreadId,
      claim: Parameters<FleetSummaryReporter.FleetSummaryReporter["Service"]["trackTask"]>[1],
      options?: { readonly subtask?: boolean },
    ) =>
      Effect.sync(() => {
        events.push({ kind: "trackDurable", threadId: id, subtask: options?.subtask ?? false });
        if (options?.subtask === true && !leases.has(id)) {
          leases.set(id, {
            threadId: id,
            coordinator: EnvironmentId.make(claim.fleetId),
            repo: claim.repo,
            issue: claim.issue,
            taskId: claim.taskId,
            attempt: claim.attempt,
            lost: false,
          });
        }
      }).pipe(
        Effect.andThen(onTrack === undefined ? Effect.void : onTrack()),
        Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate)),
      ),
    heartbeatNow: () =>
      Effect.sync(() => {
        events.push({ kind: "heartbeat" });
      }),
    subtaskLeases: () => Effect.sync(() => [...leases.values()]),
    trackAdhoc: () => Effect.void,
    reportStatus: (
      id: ThreadId,
      coordinator: EnvironmentId,
      status: FleetTaskStatus,
      reason?: string,
    ) =>
      Effect.gen(function* () {
        if (script?.onReport !== undefined) yield* script.onReport();
        events.push({
          kind: "report",
          threadId: id,
          status,
          coordinator,
          ...(reason === undefined ? {} : { reason }),
        });
        const outcome = outcomes?.shift() ?? "recorded";
        if (outcome === "transport-failure") {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: "link down",
          });
        }
        return outcome;
      }),
    untrack: (id: ThreadId) =>
      Effect.sync(() => {
        events.push({ kind: "untrack", threadId: id });
        leases.delete(id);
      }),
    handle: () => Effect.void,
    start: () => Effect.void,
  });
};

const openerLayer = (
  events: Array<PickupEvent>,
  openError?: Orchestrator.OrchestratorV2Error,
  onOpen?: () => Effect.Effect<void>,
) =>
  Layer.succeed(
    SessionOpener,
    SessionOpener.of({
      open: (session) =>
        Effect.gen(function* () {
          if (openError !== undefined) return yield* openError;
          events.push({
            kind: "open",
            session: {
              projectId: session.projectId,
              threadId: session.threadId,
              branch: session.branch,
              worktreePath: session.worktreePath,
              text: session.text,
            },
          });
          if (onOpen !== undefined) yield* onOpen();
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

/** The fake driver, except `git ls-remote` exits non-zero as an unreachable remote does. */
const lsRemoteFailingDriverLayer = (fake: FakeWorktreeGit) =>
  Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.gen(function* () {
      const base = yield* GitVcsDriver.GitVcsDriver;
      return {
        ...base,
        execute: (input) =>
          input.args[0] === "ls-remote"
            ? Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(1),
                stdout: "",
                stderr: "fatal: unable to access remote",
                stdoutTruncated: false,
                stderrTruncated: false,
              })
            : base.execute(input),
      } satisfies GitVcsDriver.GitVcsDriver["Service"];
    }).pipe(Effect.provide(fakeWorktreeDriverLayer(fake))),
  );

const runFixture = (status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: RunId.make("run-1"),
  threadId: ThreadId.make(threadId),
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("instance-1"),
  modelSelection: { instanceId: ProviderInstanceId.make("instance-1"), model: "model-1" },
  providerThreadId: null,
  userMessageId: MessageId.make("message-1"),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(1_700_000_000_000),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** What the thread service answers to one `interruptThread`; `fail` is a typed service failure. */
type InterruptOutcome = "no_active_run" | "already_terminal" | "interrupt_requested" | "fail";

const shellOf = (id: string, projectId: string): OrchestrationV2ThreadShell => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make(projectId),
  title: `Shell ${id}`,
  providerInstanceId: ProviderInstanceId.make("instance-1"),
  modelSelection: { instanceId: ProviderInstanceId.make("instance-1"), model: "model-1" },
  runtimeMode: "auto",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  lineage: {
    rootThreadId: ThreadId.make(id),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "running",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: DateTime.makeUnsafe(1_700_000_000_000),
  updatedAt: DateTime.makeUnsafe(1_700_000_000_000),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
});

/** Shells the stop path resolves interrupt targets from; absent ids read as purged. */
const projectionsLayer = (
  shells: Readonly<Record<string, string>>,
  unreadable: ReadonlySet<string> = new Set(),
) =>
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (id: ThreadId) => {
      if (unreadable.has(id))
        return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id }));
      const projectId = shells[id];
      return Effect.succeed(projectId === undefined ? null : shellOf(id, projectId));
    },
  });

/** Records stop calls into the shared event log and answers `interruptScript` in order. */
const managementLayer = (
  events: Array<PickupEvent>,
  interruptScript: Array<InterruptOutcome>,
  forceStopFails = false,
) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    interruptThread: (input) =>
      Effect.gen(function* () {
        events.push({
          kind: "interrupt",
          threadId: input.threadId,
          projectId: input.projectId,
          commandId: input.commandId,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        const outcome = interruptScript.shift() ?? "no_active_run";
        if (outcome === "fail") {
          return yield* new ThreadManagementService.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          });
        }
        if (outcome === "already_terminal") {
          return {
            type: "already_terminal" as const,
            run: { ...runFixture("completed"), status: "completed" as const },
          };
        }
        if (outcome === "interrupt_requested") {
          return {
            type: "interrupt_requested" as const,
            run: runFixture("running"),
            dispatch: { sequence: 1, storedEvents: [] },
          };
        }
        return { type: "no_active_run" as const };
      }),
    forceStopThread: (input) =>
      Effect.gen(function* () {
        events.push({ kind: "forceStop", threadId: input.threadId });
        if (forceStopFails) {
          return yield* new OrchestrationV2ForceStopThreadError({ threadId: input.threadId });
        }
        return { outcome: "killed" as const, sharedWithThreadIds: [] };
      }),
  });

// Sqlite is merged into the output so the test body reads rows with the same client.
const executorLayer = (
  filename: string,
  events: Array<PickupEvent>,
  fake: FakeWorktreeGit,
  options?: {
    readonly gate?: Deferred.Deferred<void>;
    readonly script?: { outcomes: Array<ReportOutcome>; onReport?: () => Effect.Effect<void> };
    readonly openError?: Orchestrator.OrchestratorV2Error;
    readonly onOpen?: () => Effect.Effect<void>;
    readonly onTrack?: () => Effect.Effect<void>;
    readonly lsRemoteFails?: boolean;
    readonly leases?: Leases;
    readonly interruptScript?: Array<InterruptOutcome>;
    readonly forceStopFails?: boolean;
    readonly shells?: Readonly<Record<string, string>>;
    readonly unreadableShells?: ReadonlySet<string>;
  },
) =>
  FleetTaskExecutor.layer.pipe(
    Layer.provideMerge(
      reporterLayer(
        events,
        options?.leases ?? new Map(),
        options?.gate,
        options?.script,
        options?.onTrack,
      ),
    ),
    Layer.provideMerge(openerLayer(events, options?.openError, options?.onOpen)),
    Layer.provideMerge(projectsLayer),
    Layer.provideMerge(gitLayer(fake, events)),
    Layer.provideMerge(
      options?.lsRemoteFails === true
        ? lsRemoteFailingDriverLayer(fake)
        : fakeWorktreeDriverLayer(fake),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
    Layer.provideMerge(
      managementLayer(events, options?.interruptScript ?? [], options?.forceStopFails),
    ),
    Layer.provideMerge(projectionsLayer(options?.shells ?? {}, options?.unreadableShells)),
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
        expect(kinds).toEqual(["trackDurable", "heartbeat", "worktree", "open"]);
        expect(events[0]).toMatchObject({ kind: "trackDurable", threadId, subtask: true });
        const opened = events.find((event) => event.kind === "open")?.session;
        expect(opened?.threadId).toBe(threadId);
        expect(opened?.projectId).toBe(project.id);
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

it.effect("the worktree is not prepared while the durable registration is still pending", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const fake = unpushedFixture();
      const gate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        const polling = yield* Effect.forkChild(executor.poll());

        // The registration call has been made but has not returned: no heartbeat,
        // no worktree, no session while the wait drags on.
        yield* TestClock.adjust("5 seconds");
        expect(events.map((event) => event.kind)).toEqual(["trackDurable"]);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(polling);
        expect(events.map((event) => event.kind)).toEqual([
          "trackDurable",
          "heartbeat",
          "worktree",
          "open",
        ]);
      }).pipe(Effect.provide(executorLayer(":memory:", events, fake, { gate })));
    }),
  ),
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

it.effect("a diverged worktree reports interrupted and is never picked up again", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    fake.branches.add(branch);
    fake.localShas.set(branch, "b02f4d147eac462e561f60c47c7d1b1e222acb89");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toEqual([
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "interrupted",
          reason: "diverged",
        },
      ]);
      expect(events.filter((event) => event.kind === "open" || event.kind === "worktree")).toEqual(
        [],
      );
      expect(events.filter((event) => event.kind === "untrack")).toEqual([
        { kind: "untrack", threadId },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "这台电脑上的分支和远端分叉",
      });
      const count = events.length;
      yield* executor.poll();
      expect(events).toHaveLength(count);
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake)));
  }),
);

it.effect("unreadable remote is retried twice and failed on the third attempt", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    fake.unreadable.add(branch);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      for (const tries of [1, 2]) {
        yield* executor.poll();
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "accepted", tries });
        expect(events.filter((event) => event.kind === "report")).toEqual([]);
      }
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toEqual([
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "failed",
          reason: "unreadable",
        },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        tries: 3,
        reason: "读不到远端",
      });
      expect(events.filter((event) => event.kind === "untrack")).toEqual([
        { kind: "untrack", threadId },
      ]);
      const count = events.length;
      yield* executor.poll();
      expect(events).toHaveLength(count);
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake)));
  }),
);

it.effect("a non-zero ls-remote exit is retried twice and failed on the third attempt", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      for (const tries of [1, 2]) {
        yield* executor.poll();
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "accepted", tries });
        expect(events.filter((event) => event.kind === "report")).toEqual([]);
      }
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toEqual([
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "failed",
          reason: "unreadable",
        },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        tries: 3,
        reason: "读不到远端",
      });
      expect(events.filter((event) => event.kind === "open" || event.kind === "worktree")).toEqual(
        [],
      );
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake, { lsRemoteFails: true })));
  }),
);

it.effect("session opening failure is reported after three tries", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = pushedFixture();
    const error = new Orchestrator.OrchestratorDispatchError({
      commandId: CommandId.make("open"),
      commandType: "thread.create",
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      for (const tries of [1, 2, 3]) {
        yield* executor.poll();
        if (tries < 3) expect(events.filter((event) => event.kind === "report")).toEqual([]);
      }
      expect(events.filter((event) => event.kind === "report")).toEqual([
        { kind: "report", threadId, coordinator: "coordinator", status: "failed" },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "stopped", tries: 3 });
      expect((yield* FleetTaskPickups.list(sql))[0]?.reason).toContain(error.message);
    }).pipe(Effect.provide(executorLayer(":memory:", events, fake, { openError: error })));
  }),
);

it.effect("a stale status report marks the pickup lost and is not reported again", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    fake.branches.add(branch);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      // A stale report is not recorded, so the reporting flow itself untracks nothing.
      expect(events.filter((event) => event.kind === "untrack")).toEqual([]);
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toHaveLength(1);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "lost" });
      // The next round retires the registration of a row that ended lost.
      expect(events.filter((event) => event.kind === "untrack")).toEqual([
        { kind: "untrack", threadId },
      ]);
    }).pipe(
      Effect.provide(executorLayer(":memory:", events, fake, { script: { outcomes: ["stale"] } })),
    );
  }),
);

it.effect(
  "an untracked status report leaves the row reporting, keeps tracking, and reports again",
  () =>
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const fake = unpushedFixture();
      fake.branches.add(branch);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        yield* executor.poll();
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
          phase: "reporting-interrupted",
        });
        expect(events.filter((event) => event.kind === "untrack")).toEqual([]);
        expect(events.filter((event) => event.kind === "report")).toHaveLength(1);
        yield* executor.poll();
        expect(events.filter((event) => event.kind === "report")).toHaveLength(2);
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "stopped" });
      }).pipe(
        Effect.provide(
          executorLayer(":memory:", events, fake, { script: { outcomes: ["untracked"] } }),
        ),
      );
    }),
);

it.effect("a failed status transport is retried without another pickup try", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const fake = unpushedFixture();
    fake.unreadable.add(branch);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      yield* executor.poll();
      yield* executor.poll();
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "reporting-failed",
        tries: 3,
        reason: "读不到远端",
      });
      fake.unreadable.clear();
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toEqual([
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "failed",
          reason: "unreadable",
        },
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "failed",
          reason: "unreadable",
        },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "stopped", tries: 3 });
      expect(events.filter((event) => event.kind === "open")).toEqual([]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, fake, {
          script: { outcomes: ["transport-failure", "recorded"] },
        }),
      ),
    );
  }),
);

it.effect(
  "a newer attempt registered mid-report is never clobbered by the old terminal write",
  () =>
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const fake = unpushedFixture();
      // Diverged for attempt 2: the terminal write of the old attempt must miss
      // once the heartbeat has already re-armed the row for attempt 3.
      fake.branches.add(branch);
      fake.localShas.set(branch, "b02f4d147eac462e561f60c47c7d1b1e222acb89");
      const newer = {
        ...assignment.value,
        attempt: 3,
        fencing: "3",
      };
      // The executor's client and the hook's client share one database through the
      // named in-memory cache, so the hook needs no ambient SqlClient service.
      const filename = "file:fleet-executor-race?mode=memory&cache=shared";
      const hookSqlLayer = NodeSqliteClient.layer({ filename });
      const bump = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, newer);
      }).pipe(Effect.provide(hookSqlLayer), Effect.orDie);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        yield* executor.poll();
        expect(events.filter((event) => event.kind === "report")).toEqual([
          {
            kind: "report",
            threadId,
            coordinator: "coordinator",
            status: "interrupted",
            reason: "diverged",
          },
        ]);
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
          attempt: 3,
          phase: "accepted",
          tries: 0,
        });
      }).pipe(
        Effect.provide(
          executorLayer(filename, events, fake, {
            script: { outcomes: ["recorded"], onReport: () => bump },
          }),
        ),
      );
    }),
);
const lease = (attempt: number, lost = false): FleetSummaryReporter.SubtaskLease => ({
  threadId: ThreadId.make(`fleet:example/one:7:subtask-a:a${attempt}`),
  coordinator: EnvironmentId.make("coordinator"),
  repo: "example/one",
  issue: 7,
  taskId: "subtask-a",
  attempt,
  lost,
});

const leasesOf = (...items: ReadonlyArray<FleetSummaryReporter.SubtaskLease>): Leases =>
  new Map(items.map((item) => [item.threadId, item]));

const loseLease = (leases: Leases, id: string) =>
  Effect.sync(() => {
    const current = leases.get(id);
    if (current !== undefined) leases.set(id, { ...current, lost: true });
  });

const kindsOf = (events: ReadonlyArray<PickupEvent>) => events.map((event) => event.kind);

const stopCommand = (id: string, round: number) => `fleet-lease-stop:${id}:${round}`;

const a1Thread = lease(1).threadId;

it.effect("a lost lease on an accepted row marks it stopped and never opens a session", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events).toEqual([{ kind: "untrack", threadId }]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "租约已丢失",
      });
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), { leases: leasesOf(lease(2, true)) }),
      ),
    );
  }),
);

it.effect("a restart with an opened row and a lost registration stops, marks, then untracks", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events).toEqual([
        {
          kind: "interrupt",
          threadId,
          projectId: project.id,
          commandId: stopCommand(threadId, 0),
          reason: "租约已丢失",
        },
        { kind: "untrack", threadId },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "stopped" });
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), {
          leases: leasesOf(lease(2, true)),
          shells: { [threadId]: project.id },
        }),
      ),
    );
  }),
);

it.effect("a lease lost while the registration is landing stops before any worktree work", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const leases: Leases = new Map();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(kindsOf(events)).toEqual(["trackDurable", "heartbeat"]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "租约已丢失",
      });
      yield* executor.poll();
      expect(kindsOf(events)).toEqual(["trackDurable", "heartbeat", "untrack"]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases,
          onTrack: () => loseLease(leases, threadId),
        }),
      ),
    );
  }),
);

it.effect("a lease lost while the session opens is stopped right after the open", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const leases: Leases = new Map();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(kindsOf(events)).toEqual([
        "trackDurable",
        "heartbeat",
        "worktree",
        "open",
        "interrupt",
        "untrack",
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "租约已丢失",
      });
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases,
          onOpen: () => loseLease(leases, threadId),
          shells: { [threadId]: project.id },
        }),
      ),
    );
  }),
);

it.effect("a live older attempt is stopped and untracked before the newer one registers", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.map((event) => [event.kind, event.threadId])).toEqual([
        ["interrupt", a1Thread],
        ["untrack", a1Thread],
        ["trackDurable", threadId],
        ["heartbeat", undefined],
        ["worktree", undefined],
        ["open", undefined],
      ]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases: leasesOf(lease(1)),
          shells: { [a1Thread]: project.id },
        }),
      ),
    );
  }),
);

it.effect("an interrupt that is only requested does not count as stopped", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const leases = leasesOf(lease(1));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.map((event) => [event.kind, event.commandId])).toEqual([
        ["interrupt", stopCommand(a1Thread, 0)],
      ]);
      expect(leases.has(a1Thread)).toBe(true);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "accepted",
        tries: 0,
      });
      yield* executor.poll();
      expect(events.map((event) => event.kind)).toEqual([
        "interrupt",
        "interrupt",
        "untrack",
        "trackDurable",
        "heartbeat",
        "worktree",
        "open",
      ]);
      expect(events[1]?.commandId).toBe(stopCommand(a1Thread, 1));
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases,
          shells: { [a1Thread]: project.id },
          interruptScript: ["interrupt_requested", "no_active_run"],
        }),
      ),
    );
  }),
);

it.effect("a stop that keeps failing is retried every round and escalates to force stop", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const leases = leasesOf(lease(2, true));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      const rounds: Array<ReadonlyArray<string>> = [];
      for (let round = 0; round < 5; round += 1) {
        const before = events.length;
        yield* executor.poll();
        rounds.push(events.slice(before).map((event) => event.kind));
      }
      expect(rounds).toEqual([
        ["interrupt"],
        ["interrupt"],
        ["interrupt", "forceStop"],
        ["interrupt", "forceStop"],
        ["interrupt", "untrack"],
      ]);
      expect(
        events.filter((event) => event.kind === "interrupt").map((event) => event.commandId),
      ).toEqual([0, 1, 2, 3, 4].map((round) => stopCommand(threadId, round)));
      const reasons = events.filter((event) => event.kind === "interrupt").map((e) => e.reason);
      expect(reasons[0]).toBe("租约已丢失");
      expect(reasons[1]).toContain("停会话失败：");
      expect(leases.has(threadId)).toBe(false);
      // A confirmed stop forgets the failures: the same thread losing a lease
      // again starts over at round 0, without a force stop on its first failure.
      leases.set(threadId, lease(2, true));
      const before = events.length;
      yield* executor.poll();
      expect(
        events.slice(before).map((event) => [event.kind, event.commandId, event.reason]),
      ).toEqual([["interrupt", stopCommand(threadId, 0), "租约已丢失"]]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), {
          leases,
          shells: { [threadId]: project.id },
          interruptScript: ["fail", "fail", "fail", "interrupt_requested", "no_active_run", "fail"],
        }),
      ),
    );
  }),
);

it.effect(
  "a stuck stop warns on its first failure, every sixth round after, and once on force stop",
  () => {
    const warnings: Array<{ readonly name: string; readonly rounds: unknown }> = [];
    const captureWarnings = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel !== "Warn") return;
      const parts = message as ReadonlyArray<unknown>;
      const annotations = parts[1] as { readonly rounds?: unknown } | undefined;
      warnings.push({ name: String(parts[0]), rounds: annotations?.rounds });
    });
    const events: Array<PickupEvent> = [];
    const leases = leasesOf(lease(2, true));
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      for (let round = 0; round < 14; round += 1) yield* executor.poll();
      // Counted in rounds, never in time.
      expect(events.filter((event) => event.kind === "interrupt")).toHaveLength(14);
      expect(warnings.filter((warning) => warning.name === "fleet.executor.stop-failed")).toEqual(
        [1, 6, 12].map((rounds) => ({ name: "fleet.executor.stop-failed", rounds })),
      );
      expect(warnings.filter((warning) => warning.name === "fleet.executor.force-stop")).toEqual([
        { name: "fleet.executor.force-stop", rounds: 3 },
      ]);
      // Force stop fails from round 3 on but is reported only on rounds 6 and 12.
      expect(
        warnings.filter((warning) => warning.name === "fleet.executor.force-stop-failed"),
      ).toHaveLength(2);
      expect(leases.has(threadId)).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          executorLayer(":memory:", events, pushedFixture(), {
            leases,
            shells: { [threadId]: project.id },
            interruptScript: Array.from({ length: 14 }, () => "fail" as const),
            forceStopFails: true,
          }),
          Logger.layer([captureWarnings], { mergeWithExisting: false }),
        ),
      ),
    );
  },
);

it.effect("a shell that cannot be read is not a stopped session", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const leases = leasesOf(lease(2, true));
    yield* Effect.gen(function* () {
      yield* FleetTaskPickups.migrate;
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events).toEqual([]);
      expect(leases.has(threadId)).toBe(true);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), {
          leases,
          unreadableShells: new Set([threadId]),
        }),
      ),
    );
  }),
);

it.effect("the same lost lease on two rounds marks the row once and untracks once", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      const first = (yield* FleetTaskPickups.list(sql))[0];
      expect(first).toMatchObject({ phase: "stopped" });
      yield* TestClock.adjust("1 seconds");
      yield* executor.poll();
      const second = (yield* FleetTaskPickups.list(sql))[0];
      expect(second?.updatedAt).toBe(first?.updatedAt);
      expect(kindsOf(events)).toEqual(["interrupt", "interrupt", "untrack"]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), {
          leases: leasesOf(lease(2, true)),
          shells: { [threadId]: project.id },
          interruptScript: ["interrupt_requested", "no_active_run"],
        }),
      ),
    );
  }),
);

it.effect.each(["no_active_run", "already_terminal"] as const)(
  "an interrupt answered %s is a stopped session: no force stop, one untrack",
  (outcome) =>
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        yield* executor.poll();
        expect(kindsOf(events)).toEqual(["interrupt", "untrack"]);
        expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "stopped" });
      }).pipe(
        Effect.provide(
          executorLayer(":memory:", events, pushedFixture(), {
            leases: leasesOf(lease(2, true)),
            shells: { [threadId]: project.id },
            interruptScript: [outcome],
          }),
        ),
      );
    }),
);

it.effect("two overlapping polls never interleave: the session opens once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        const first = yield* Effect.forkChild(executor.poll());
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(executor.poll());
        yield* TestClock.adjust("5 seconds");
        expect(kindsOf(events)).toEqual(["trackDurable"]);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(kindsOf(events)).toEqual(["trackDurable", "heartbeat", "worktree", "open"]);
      }).pipe(
        Effect.provide(
          executorLayer(":memory:", events, unpushedFixture(), {
            gate,
            onTrack: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  ),
);

it.effect("an attempt bump while opening stops the superseded session and leaves the new row", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const filename = "file:fleet-executor-mid-open?mode=memory&cache=shared";
    const hookSqlLayer = NodeSqliteClient.layer({ filename });
    const bump = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, {
        ...assignment.value,
        attempt: 3,
        fencing: "3",
      });
    }).pipe(Effect.provide(hookSqlLayer), Effect.orDie);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "interrupt")).toMatchObject([
        { threadId, projectId: project.id },
      ]);
      expect(events.filter((event) => event.kind === "untrack")).toEqual([
        { kind: "untrack", threadId },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        attempt: 3,
        phase: "accepted",
        threadId: null,
      });
    }).pipe(
      Effect.provide(
        executorLayer(filename, events, pushedFixture(), {
          onOpen: () => bump,
          shells: { [threadId]: project.id },
        }),
      ),
    );
  }),
);

it.effect("a row stopped while its session opens is not reopened and the session is stopped", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const filename = "file:fleet-executor-stopped-mid-open?mode=memory&cache=shared";
    const stopRow = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.markStopped(sql, { ...assignment.value, reason: "elsewhere" });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })), Effect.orDie);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(kindsOf(events)).toEqual([
        "trackDurable",
        "heartbeat",
        "worktree",
        "open",
        "interrupt",
        "untrack",
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "elsewhere",
        threadId: null,
      });
    }).pipe(
      Effect.provide(
        executorLayer(filename, events, unpushedFixture(), {
          onOpen: () => stopRow,
          shells: { [threadId]: project.id },
        }),
      ),
    );
  }),
);

it.effect("a lost older attempt leaves the newer attempt's row alone", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.map((event) => [event.kind, event.threadId])).toEqual([
        ["interrupt", a1Thread],
        ["untrack", a1Thread],
        ["trackDurable", threadId],
        ["heartbeat", undefined],
        ["worktree", undefined],
        ["open", undefined],
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        attempt: 2,
        phase: "opened",
        reason: null,
      });
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases: leasesOf(lease(1, true)),
          shells: { [a1Thread]: project.id },
        }),
      ),
    );
  }),
);

it.effect("a lost lease leaves a row that is reporting its terminal status to that flow", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* sql`UPDATE fleet_task_pickups SET phase = 'reporting-failed', reason = '读不到远端'`;
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.filter((event) => event.kind === "report")).toEqual([
        {
          kind: "report",
          threadId,
          coordinator: "coordinator",
          status: "failed",
          reason: "unreadable",
        },
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({
        phase: "stopped",
        reason: "读不到远端",
      });
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases: leasesOf(lease(2, true)),
        }),
      ),
    );
  }),
);

it.effect.each(["stopped", "lost"] as const)(
  "a live registration whose same-attempt row is already %s is retired",
  (phase) =>
    Effect.gen(function* () {
      const events: Array<PickupEvent> = [];
      const leases = leasesOf(lease(2));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* FleetTaskPickups.migrate;
        yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
        yield* sql`UPDATE fleet_task_pickups SET phase = ${phase}, reason = 'x'`;
        const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
        yield* executor.poll();
        expect(kindsOf(events)).toEqual(["interrupt", "untrack"]);
        expect(leases.size).toBe(0);
      }).pipe(
        Effect.provide(
          executorLayer(":memory:", events, unpushedFixture(), {
            leases,
            shells: { [threadId]: project.id },
          }),
        ),
      );
    }),
);

it.effect("a live registration of a running or unknown row is never touched", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const other = { ...lease(2), taskId: "someone-else", threadId: ThreadId.make("other-thread") };
    const leases = leasesOf(lease(2), other);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, { ...assignment.value, threadId });
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events).toEqual([]);
      expect(leases.size).toBe(2);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), {
          leases,
          shells: { [threadId]: project.id, "other-thread": project.id },
        }),
      ),
    );
  }),
);

it.effect("a stuck registration of a newer attempt neither holds up nor stops this attempt", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    const newer = lease(3, true);
    const leases = leasesOf(newer);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events.map((event) => [event.kind, event.threadId])).toEqual([
        ["interrupt", newer.threadId],
        ["trackDurable", threadId],
        ["heartbeat", undefined],
        ["worktree", undefined],
        ["open", undefined],
      ]);
      expect((yield* FleetTaskPickups.list(sql))[0]).toMatchObject({ phase: "opened" });
      expect(leases.has(newer.threadId)).toBe(true);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, unpushedFixture(), {
          leases,
          shells: { [newer.threadId]: project.id },
          interruptScript: ["interrupt_requested"],
        }),
      ),
    );
  }),
);

it.effect("a lost registration with no pickup row is still retired", () =>
  Effect.gen(function* () {
    const events: Array<PickupEvent> = [];
    yield* Effect.gen(function* () {
      yield* FleetTaskPickups.migrate;
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor;
      yield* executor.poll();
      expect(events).toEqual([{ kind: "untrack", threadId }]);
    }).pipe(
      Effect.provide(
        executorLayer(":memory:", events, pushedFixture(), { leases: leasesOf(lease(2, true)) }),
      ),
    );
  }),
);

const workerExecutorLayer = (polls: Ref.Ref<number>) =>
  Layer.succeed(FleetTaskExecutor.FleetTaskExecutor, {
    poll: () => Ref.update(polls, (count) => count + 1),
  } as unknown as FleetTaskExecutor.FleetTaskExecutor["Service"]);

it.effect("the polling worker polls at the configured interval", () =>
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

it.effect(
  "a crash before markOpened replays the same command ids and never duplicates the session",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const dispatchResults = yield* Ref.make<
        ReadonlyArray<Orchestrator.OrchestratorV2DispatchResult>
      >([]);
      const spied: Orchestrator.OrchestratorV2["Service"] = {
        ...orchestrator,
        dispatch: (command) =>
          Ref.update(dispatched, (items) => [...items, command]).pipe(
            Effect.andThen(
              orchestrator
                .dispatch(command)
                .pipe(
                  Effect.tap((result) =>
                    Ref.update(dispatchResults, (items) => [...items, result]),
                  ),
                ),
            ),
          ),
      };
      const openLayer = SessionOpening.liveOpener.pipe(
        Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, spied)),
      );
      const fake = unpushedFixture();

      // The test shares one in-memory database for pickups and the orchestrator;
      // production splits them, but the receipt dedupe under test lives entirely
      // in the orchestration database either way.
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const executor = yield* FleetTaskExecutor.FleetTaskExecutor.pipe(
        Effect.provide(
          FleetTaskExecutor.layer.pipe(
            Layer.provideMerge(reporterLayer([], new Map())),
            Layer.provideMerge(projectsLayer),
            Layer.provideMerge(gitLayer(fake, [])),
            Layer.provideMerge(fakeWorktreeDriverLayer(fake)),
            Layer.provideMerge(managementLayer([], [])),
            Layer.provideMerge(projectionsLayer({})),
            Layer.provideMerge(openLayer),
          ),
        ),
      );

      yield* executor.poll();
      expect((yield* Ref.get(dispatched)).length).toBe(2);

      // The first poll pushed nothing in this fixture; the reuse path needs the
      // branch's remote head to match its local tip, or re-preparation rejects.
      const pushedSha = "e02f4d147eac462e561f60c47c7d1b1e222acb89";
      fake.remoteHeads.set(branch, pushedSha);
      fake.localShas.set(branch, pushedSha);

      // Simulate the crash: opener succeeded, markOpened never ran.
      yield* sql`UPDATE fleet_task_pickups SET phase = 'accepted', thread_id = NULL`;
      yield* executor.poll();

      const commands = yield* Ref.get(dispatched);
      const creates = commands.filter((command) => command.type === "thread.create");
      const messages = commands.filter((command) => command.type === "message.dispatch");
      expect(creates).toHaveLength(2);
      expect(creates[0]?.commandId).toBe(creates[1]?.commandId);
      expect(creates[0]?.commandId).toBe(`pipeline:create:${threadId}`);
      expect(messages).toHaveLength(2);
      expect(messages[0]?.commandId).toBe(messages[1]?.commandId);

      // The replays deduplicated at the command receipt: the orchestrator itself
      // reports both retried commands as replays instead of re-committing events.
      const results = yield* Ref.get(dispatchResults);
      expect(results).toHaveLength(4);
      expect(results[2]?.replayed).toBe(true);
      expect(results[3]?.replayed).toBe(true);
      expect(results[0]?.replayed).toBeUndefined();
      const rows = yield* FleetTaskPickups.list(sql);
      expect(rows[0]).toMatchObject({ phase: "opened", threadId, tries: 0 });
    }).pipe(Effect.provide(crashHarnessLayer)),
);

it.effect("the pickup worker polls with the redispatch switch off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const polls = yield* Ref.make(0);
      yield* Layer.build(
        FleetTaskExecutor.layerWorker.pipe(
          Layer.provideMerge(
            Layer.succeed(FleetTaskExecutor.FleetTaskExecutor, {
              poll: () => Ref.update(polls, (n) => n + 1).pipe(Effect.asVoid),
            }),
          ),
          Layer.provide(
            Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: false }),
          ),
        ),
      );
      // The switch gates only the automatic redispatch tick and the create tool's
      // visibility; heartbeat receipts still write pickups, so the executor must
      // keep picking them up with the switch off.
      yield* TestClock.adjust("11 seconds");
      expect(yield* Ref.get(polls)).toBe(1);
    }),
  ),
);
