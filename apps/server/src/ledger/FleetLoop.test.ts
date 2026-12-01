import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  FleetClaimHeartbeatInput,
  FleetClaimLeaseInput,
  FleetClaimStatusInput,
  FleetSummaryReportInput,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  MessageId,
  RunId,
  ThreadId,
  type Project,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as FleetTaskControl from "./FleetTaskControl.ts";
import * as FleetTaskExecutor from "./FleetTaskExecutor.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as FleetTasks from "./FleetTasks.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { SessionOpener } from "../pipeline/sessionOpening.ts";
import {
  fakeWorktreeDriverLayer,
  fakeWorktreeGitLayer,
  makeFakeWorktreeGit,
} from "../pipeline/worktreeGit.testkit.ts";

const repo = "example/one";
const key = { repo, issue: 7, taskId: "child" } as const;
const at = DateTime.makeUnsafe(1_700_000_000_000);
const modelSelection = { instanceId: ProviderInstanceId.make("replay"), model: "test" };
const project: Project = {
  id: ProjectId.make("project"),
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: {
    canonicalKey: "github.com/example/one",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/example/one.git",
    },
    owner: "example",
    name: "one",
  },
  defaultModelSelection: modelSelection,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z" as Project["createdAt"],
  updatedAt: "2026-01-01T00:00:00.000Z" as Project["updatedAt"],
  deletedAt: null,
};

const shell = (
  id: ThreadId,
  status: OrchestrationV2ThreadShell["status"],
): OrchestrationV2ThreadShell => ({
  id,
  projectId: project.id,
  title: "Task",
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  runtimeMode: "auto",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status,
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
});
const run = (id: ThreadId): OrchestrationV2Run => ({
  id: RunId.make(`run:${id}`),
  threadId: id,
  ordinal: 1,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("message"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: at,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

const coordinator = Effect.gen(function* () {
  const context = yield* FleetRedispatch.layerForTest(
    "file:loop-coordinator?mode=memory&cache=shared",
    "coordinator",
    undefined,
    { enabled: true },
  ).pipe(Layer.build);
  const sql = Context.get(context, SqlClient.SqlClient);
  const claims = Context.get(context, FleetClaims.FleetClaims);
  const terms = Context.get(context, CoordinatorTerm.CoordinatorTerm);
  yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
  yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
  const root = yield* claims.claim(
    { sessionId: "root", environmentId: "coordinator" },
    { repo, issue: 7, taskId: "root", idempotencyKey: "root" },
  );
  const controlContext = yield* FleetTaskControl.layerForTest(
    "file:loop-coordinator?mode=memory&cache=shared",
  ).pipe(Layer.build);
  return {
    sql,
    claims,
    terms,
    root,
    summary: Context.get(context, FleetSummary.FleetSummary),
    redispatch: Context.get(context, FleetRedispatch.FleetRedispatch),
    controlContext,
  };
});

const decodeHeartbeatInput = Schema.decodeUnknownEffect(FleetClaimHeartbeatInput);
const decodeLeaseInput = Schema.decodeUnknownEffect(FleetClaimLeaseInput);
const decodeStatusInput = Schema.decodeUnknownEffect(FleetClaimStatusInput);
const decodeSummaryInput = Schema.decodeUnknownEffect(FleetSummaryReportInput);

const decodeWire = <A>(schema: Schema.Decoder<A>, wire: unknown) =>
  Schema.decodeEffect(schema)(wire);

// Decode requests and replies at the same boundary as the peer RPC; the coordinator services own all state.
const peerLayer = (id: string, c: Effect.Success<typeof coordinator>) =>
  Layer.mock(PeerMcpClient.PeerMcpClient)({
    call: (request) =>
      Effect.gen(function* () {
        if (request.environmentId !== "coordinator")
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: "unknown peer",
          });
        const caller = { sessionId: id, environmentId: id };
        const result = yield* Effect.gen(function* () {
          switch (request.tool) {
            case "fleet_heartbeat":
              return yield* c.claims.heartbeat(id, yield* decodeHeartbeatInput(request.arguments));
            case "fleet_release":
              return yield* c.claims.release(caller, yield* decodeLeaseInput(request.arguments));
            case "fleet_report_status":
              return yield* c.claims.reportStatus(
                caller,
                yield* decodeStatusInput(request.arguments),
              );
            case "fleet_summary_report":
              return yield* c.summary.report(id, yield* decodeSummaryInput(request.arguments));
            default:
              return yield* Effect.die(`unexpected peer tool ${request.tool}`);
          }
        }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: String(error) }),
          ),
        );
        // The wire round-trips JSON, as the peer HTTP link does; undefined fields drop out.
        return yield* decodeWire(request.success, JSON.parse(JSON.stringify(result))).pipe(
          Effect.orDie,
        );
      }),
  });

const worker = (id: string, c: Effect.Success<typeof coordinator>) =>
  Effect.gen(function* () {
    const shells = yield* Ref.make(new Map<ThreadId, OrchestrationV2ThreadShell>());
    const fake = makeFakeWorktreeGit();
    const created = yield* Ref.make<ReadonlyArray<string>>([]);
    const filename = `file:loop-${id}?mode=memory&cache=shared`;
    const database = NodeSqliteClient.layer({ filename });
    const projects = Layer.mock(ProjectService.ProjectService)({
      listPage: () => Effect.succeed({ projects: [project], nextCursor: null }),
    });
    const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (threadId) =>
        Ref.get(shells).pipe(Effect.map((map) => map.get(threadId) ?? null)),
      listActiveShellIndex: () => Effect.succeed([]),
    });
    const reporterContext = yield* FleetSummaryReporter.layerForTest(filename).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Scheduler.layer,
          projections,
          projects,
          peerLayer(id, c),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(FleetClaims.FleetClaims)({}),
          Layer.mock(FleetSummary.FleetSummary)({}),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
          }),
        ),
      ),
      Layer.build,
    );
    const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
    const terms = Context.get(reporterContext, CoordinatorTerm.CoordinatorTerm);
    yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
    const sql = Context.get(yield* database.pipe(Layer.build), SqlClient.SqlClient);
    const management = Layer.mock(ThreadManagementService.ThreadManagementService)({
      interruptThread: (input) =>
        Effect.gen(function* () {
          const current = (yield* Ref.get(shells)).get(input.threadId);
          if (current === undefined || current.status !== "running")
            return { type: "no_active_run" as const };
          yield* Ref.update(shells, (map) =>
            new Map(map).set(input.threadId, { ...current, status: "interrupted" }),
          );
          return {
            type: "interrupt_requested" as const,
            run: run(input.threadId),
            dispatch: { sequence: 1, storedEvents: [] },
          };
        }),
    });
    const opener = Layer.succeed(
      SessionOpener,
      SessionOpener.of({
        open: (session) =>
          Ref.update(shells, (map) =>
            new Map(map).set(session.threadId, shell(session.threadId, "running")),
          ),
      }),
    );
    const executorContext = yield* FleetTaskExecutor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FleetSummaryReporter.FleetSummaryReporter, reporter),
          database,
          projects,
          projections,
          management,
          opener,
          fakeWorktreeGitLayer(fake, created),
          fakeWorktreeDriverLayer(fake),
        ),
      ),
      Layer.build,
    );
    return {
      reporter,
      executor: Context.get(executorContext, FleetTaskExecutor.FleetTaskExecutor),
      sql,
      shells,
    };
  });

const snapshot = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
      const first = events[0];
      return first?.type === "snapshot" ? first.rows : [];
    }),
  );
const rows = (w: Effect.Success<ReturnType<typeof worker>>) => FleetTaskPickups.list(w.sql);
const event = (id: ThreadId) =>
  ({ threadId: id, type: "run.updated" }) as OrchestrationV2DomainEvent;
const create = (c: Effect.Success<typeof coordinator>) =>
  FleetTasks.create(c.sql, c.claims.requireCoordinator, "coordinator", {
    ...key,
    parentTaskId: "root",
    title: "Child",
    message: "Do the work",
    modelSelection,
  }).pipe(Effect.provideService(CoordinatorTerm.CoordinatorTerm, c.terms));
const setup = Effect.gen(function* () {
  const c = yield* coordinator;
  const a = yield* worker("node-a", c);
  const b = yield* worker("node-b", c);
  yield* a.reporter.heartbeatNow();
  expect(yield* create(c)).toMatchObject({
    outcome: "created",
    dispatch: "assigned",
    environmentId: "node-a",
    attempt: 1,
  });
  yield* a.reporter.heartbeatNow();
  yield* a.executor.poll();
  expect((yield* rows(a))[0]).toMatchObject({ phase: "opened", attempt: 1 });
  return { c, a, b };
});

it.effect("reports progress and completion through the three-environment loop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { c, a } = yield* setup;
      const id = ThreadId.make((yield* rows(a))[0]!.threadId!);
      yield* Ref.update(a.shells, (map) => {
        const current = map.get(id)!;
        return new Map(map).set(id, {
          ...current,
          latestVisibleMessage: {
            id: MessageId.make("progress"),
            role: "assistant",
            text: "Parser progress",
            updatedAt: at,
          },
        });
      });
      yield* a.reporter.handle(event(id));
      expect(yield* snapshot(c.summary)).toContainEqual(
        expect.objectContaining({
          ...key,
          environmentId: "node-a",
          attempt: 1,
          phase: "working",
          lastProgress: "Parser progress",
        }),
      );
      yield* Ref.update(a.shells, (map) => new Map(map).set(id, shell(id, "completed")));
      yield* a.reporter.handle(event(id));
      expect(yield* snapshot(c.summary)).toContainEqual(
        expect.objectContaining({
          ...key,
          environmentId: "node-a",
          attempt: 1,
          phase: "done",
          taskStatus: "completed",
        }),
      );
      expect(
        yield* c.sql`SELECT state, task_status FROM node_claims WHERE task_id = 'child'`,
      ).toEqual([{ state: "released", task_status: "completed" }]);
    }),
  ),
);

it.effect("redispatches an expired pickup to B after A stops", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { c, a, b } = yield* setup;
      yield* TestClock.adjust("91 seconds");
      yield* b.reporter.heartbeatNow();
      expect((yield* c.redispatch.tick).assigned).toMatchObject([
        { ...key, environmentId: "node-b", attempt: 2 },
      ]);
      yield* a.executor.poll();
      yield* a.executor.poll();
      // A's attempt-1 session is down and unregistered before B opens its own.
      expect(yield* a.reporter.subtaskLeases()).toEqual([]);
      expect(
        (yield* Ref.get(a.shells)).get(ThreadId.make("fleet:example/one:7:child:a1"))?.status,
      ).toBe("interrupted");
      yield* b.reporter.heartbeatNow();
      yield* b.executor.poll();
      expect((yield* rows(b))[0]).toMatchObject({ phase: "opened", attempt: 2 });
      yield* b.reporter.handle(event(ThreadId.make((yield* rows(b))[0]!.threadId!)));
      expect(yield* snapshot(c.summary)).toContainEqual(
        expect.objectContaining({ ...key, environmentId: "node-b", attempt: 2 }),
      );
      expect(
        (yield* snapshot(c.summary)).some((row) => row.taskId === "child" && row.attempt === 1),
      ).toBe(false);
    }),
  ),
);

// quarantine: #105 the executor untracks the stopped lease before its cancellation is ever reported, so the board row is deleted instead of showing it stopped.
it.effect.fails("a maintainer stop reaches the executor and the coordinator board", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { c, a } = yield* setup;
      const id = ThreadId.make((yield* rows(a))[0]!.threadId!);
      yield* a.reporter.handle(event(id));
      const control = Context.get(c.controlContext, FleetTaskControl.FleetTaskControl);
      expect(yield* control.stop({ ...key, expectedAttempt: 1 })).toMatchObject({
        outcome: "done",
      });
      yield* a.reporter.heartbeatNow();
      yield* a.executor.poll();
      yield* a.executor.poll();
      expect(yield* a.reporter.subtaskLeases()).toEqual([]);
      expect(yield* snapshot(c.summary)).toContainEqual(
        expect.objectContaining({ ...key, taskStatus: "cancelled" }),
      );
    }),
  ),
);

it.effect("redispatch refuses a child after its parent ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { c, a } = yield* setup;
      yield* TestClock.adjust("91 seconds");
      const root = c.root.claim!;
      expect(
        yield* c.claims.reportStatus(
          { sessionId: "root", environmentId: "coordinator" },
          {
            repo,
            issue: 7,
            taskId: "root",
            attempt: root.attempt,
            fencing: root.fencing,
            status: "completed",
          },
        ),
      ).toMatchObject({ outcome: "recorded" });
      yield* a.reporter.heartbeatNow();
      const control = Context.get(c.controlContext, FleetTaskControl.FleetTaskControl);
      expect(yield* control.redispatch({ ...key, expectedAttempt: 1 })).toMatchObject({
        outcome: "refused",
        reason: "parent-ended",
      });
      expect((yield* c.redispatch.tick).assigned).toEqual([]);
    }),
  ),
);
