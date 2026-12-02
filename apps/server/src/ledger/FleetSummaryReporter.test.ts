import type { FleetSummaryWriteResult } from "@t3tools/contracts";
import { FleetSummaryError, phaseFromSessionRun } from "@t3tools/contracts";
import * as NodeSqlite from "node:sqlite";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  type ExecutionEnvironmentDescriptor,
  FleetClaimClaimResult,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
  EnvironmentId,
  FleetSummaryReportInput,
  OrchestratorMcpFailure,
  FleetClaimHeartbeatResult,
  type FleetClaimHeartbeatInput,
  type FleetTaskAssignment,
  type PeerLinkSummary,
  type Project,
  ProjectId,
  RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import type { ServedPeer } from "../peer/PeerLinks.testkit.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as PubSub from "effect/PubSub";
import type { ApplicationStoredEvent } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { vi } from "vite-plus/test";

const projectEvent = (
  type: "project.created" | "project.meta-updated" | "project.deleted",
): ApplicationStoredEvent =>
  // The reporter's accepts watch reads only the aggregate kind; the rest of the
  // stored event is committed wire shape it never decodes.
  ({ aggregateKind: "project", type }) as ApplicationStoredEvent;

// File-backed reporters in the mid-flight test write through the worker thread,
// so a write suspends on the event loop instead of completing synchronously.
vi.mock("@t3tools/shared/nodeSqliteClient", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqliteClient>();
  return {
    ...actual,
    layer: (config: Parameters<typeof NodeSqliteClient.layer>[0]) =>
      actual.layer({
        ...config,
        ...(config.filename.includes("durable-inflight") ? { writerWorker: true } : {}),
      }),
  };
});

const coordinator = descriptorOf("coordinator", "Coordinator");
const nodeA = descriptorOf("node-a", "Node A");
const nodeB = descriptorOf("node-b", "Node B");
const limits = { runtimeMode: "auto" as const, interactionMode: "default" as const };
const at = DateTime.makeUnsafe(1_700_000_000_000);
const decodeSummaryReport = Schema.decodeUnknownEffect(FleetSummaryReportInput);
const decodePeerResult = <A>(schema: Schema.Decoder<A>, result: FleetSummaryWriteResult) =>
  Schema.decodeEffect(schema)(result);
const decodeHeartbeatResult = <A>(schema: Schema.Decoder<A>, sequence: unknown) =>
  Schema.decodeEffect(schema)({ sequence, results: [] });
const decodeLeaseResult = <A>(schema: Schema.Decoder<A>, outcome: unknown) =>
  Schema.decodeEffect(schema)({ outcome, claim: null });
const decodeHeartbeat = Schema.decodeUnknownEffect(FleetClaimHeartbeatResult);

const claimsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
  }),
).pipe(Layer.provideMerge(FleetClaims.layerForTest()));

const localReporterDependencies = Layer.mergeAll(
  Layer.mock(FleetSummary.FleetSummary)({}),
  Layer.mock(FleetClaims.FleetClaims)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("local-test")),
  }),
);

const fakeEvent = (threadId: ThreadId, type: string) =>
  ({ threadId, type }) as OrchestrationV2DomainEvent;

const shell = (
  threadId: ThreadId,
  status: OrchestrationV2ThreadShell["status"],
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: threadId,
  projectId: "project-1" as OrchestrationV2ThreadShell["projectId"],
  title: `Shell ${threadId}`,
  providerInstanceId: ProviderInstanceId.make("test-instance"),
  modelSelection: { instanceId: ProviderInstanceId.make("test-instance"), model: "test" },
  runtimeMode: "auto",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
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
  ...overrides,
});

/**
 * One linking environment: its reporter, peer client, and links. The layer is
 * built inside the caller's scope.
 */
const linkingEnvironment = (
  node: ExecutionEnvironmentDescriptor,
  shells: Ref.Ref<Map<ThreadId, OrchestrationV2ThreadShell>>,
  peer?: ServedPeer,
) =>
  Effect.gen(function* () {
    const reporterDeps = Layer.mergeAll(
      Scheduler.layer,
      localReporterDependencies,
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId: ThreadId) =>
          Effect.map(Ref.get(shells), (map) => map.get(threadId) ?? null),
      }),
    );
    const context = yield* FleetSummaryReporter.layerForTest().pipe(
      Layer.provideMerge(reporterDeps),
      Layer.provideMerge(
        peer === undefined
          ? layerLinkingEnvironment(node)
          : Layer.merge(
              Layer.succeed(PeerMcpClient.PeerMcpClient, peer.client),
              Layer.succeed(PeerLinks.PeerLinks, peer.links),
            ),
      ),
      Layer.build,
    );
    return {
      reporter: Context.get(context, FleetSummaryReporter.FleetSummaryReporter),
      client: Context.get(context, PeerMcpClient.PeerMcpClient),
      links: Context.get(context, PeerLinks.PeerLinks),
    };
  });

it.effect("两台互连环境通过真实 MCP 上报各自摘要行，改动只推该行", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const summaryContext = yield* FleetSummary.layerForTest().pipe(Layer.build);
      const coordinatorSummary = Context.get(summaryContext, FleetSummary.FleetSummary);
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        INSERT INTO node_claims (fleet_id, repo, issue, task_id, claimed_by, holder_environment,
          lease_until, executor, state, fencing, attempt, claim_idempotency_key)
        VALUES
          ('coordinator', 'example/one', 7, 'a-task', 'session-a', 'node-a',
            '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-a'),
          ('coordinator', 'example/one', 7, 'b-task', 'session-b', 'node-b',
            '2999-01-01T00:00:00.000Z', 'fleet', 'running', '1', 1, 'fixture-b')`;
      const peer = yield* servePeer(
        coordinator,
        Layer.mergeAll(
          McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer)),
          McpHttpServer.layerFleetSummaryToolkit.pipe(
            Layer.provide(Layer.succeedContext(summaryContext)),
          ),
        ),
      );
      const serveApart = (node: ExecutionEnvironmentDescriptor) =>
        Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
          Effect.flatMap((server) =>
            servePeer(
              node,
              McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer)),
            ).pipe(Effect.provideContext(server)),
          ),
        );
      const peerA = yield* serveApart(nodeA);
      const peerB = yield* serveApart(nodeB);

      const aShells = yield* Ref.make(new Map<ThreadId, OrchestrationV2ThreadShell>());
      const bShells = yield* Ref.make(new Map<ThreadId, OrchestrationV2ThreadShell>());
      const a = yield* linkingEnvironment(nodeA, aShells, peerA);
      const b = yield* linkingEnvironment(nodeB, bShells, peerB);
      yield* linkTo(a.links, peer);
      yield* linkTo(peer.links, peerA);
      yield* linkTo(b.links, peer);
      yield* linkTo(peer.links, peerB);

      const taskThreadA = ThreadId.make("thread-a-task");
      const adhocThreadA = ThreadId.make("thread-a-adhoc");
      const taskThreadB = ThreadId.make("thread-b-task");
      const adhocThreadB = ThreadId.make("thread-b-adhoc");

      const claimA = yield* a.client.call({
        environmentId: coordinator.environmentId,
        tool: "fleet_claim",
        arguments: { repo: "example/one", issue: 7, taskId: "a-task", idempotencyKey: "a-1" },
        limits,
        success: FleetClaimClaimResult,
      });
      expect(claimA.outcome).toBe("claimed");
      const claimB = yield* b.client.call({
        environmentId: coordinator.environmentId,
        tool: "fleet_claim",
        arguments: { repo: "example/one", issue: 7, taskId: "b-task", idempotencyKey: "b-1" },
        limits,
        success: FleetClaimClaimResult,
      });
      expect(claimB.outcome).toBe("claimed");
      const holderA = claimA.claim!.holderEnvironment!;
      const holderB = claimB.claim!.holderEnvironment!;
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        UPDATE node_claims SET holder_environment = ${holderA} WHERE task_id = 'a-task'`;
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        UPDATE node_claims SET holder_environment = ${holderB} WHERE task_id = 'b-task'`;
      yield* a.reporter.trackTask(taskThreadA, claimA.claim!);
      yield* b.reporter.trackTask(taskThreadB, claimB.claim!);
      yield* a.reporter.trackAdhoc(adhocThreadA, coordinator.environmentId);
      yield* b.reporter.trackAdhoc(adhocThreadB, coordinator.environmentId);

      yield* Ref.set(
        aShells,
        new Map([
          [
            taskThreadA,
            shell(taskThreadA, "running", {
              title: "A".repeat(240),
              lastError: "E".repeat(240),
              latestVisibleMessage: {
                text: "P".repeat(100_000) + "TRANSCRIPT_SENTINEL_DIFF",
              } as OrchestrationV2ThreadShell["latestVisibleMessage"],
            }),
          ],
          [
            adhocThreadA,
            shell(adhocThreadA, "waiting", {
              title: "A 的随手活",
              pendingRuntimeRequest: {
                id: "request-1" as never,
                kind: "command",
                createdAt: at,
              },
            }),
          ],
        ]),
      );
      yield* Ref.set(
        bShells,
        new Map([
          [taskThreadB, shell(taskThreadB, "running", { title: "B 的任务" })],
          [adhocThreadB, shell(adhocThreadB, "running", { title: "B 的随手活" })],
        ]),
      );

      const updates = yield* coordinatorSummary.subscribe({ cursor: 0 });
      const received = yield* Effect.forkChild(Stream.runCollect(updates.pipe(Stream.take(4))));
      for (const [reporter, threadId] of [
        [a.reporter, taskThreadA],
        [a.reporter, adhocThreadA],
        [b.reporter, taskThreadB],
        [b.reporter, adhocThreadB],
      ] as const) {
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      }
      yield* Fiber.join(received);
      yield* Ref.update(bShells, (map) =>
        new Map(map).set(taskThreadB, shell(taskThreadB, "completed", { title: "B 的任务" })),
      );
      yield* b.reporter.handle(fakeEvent(taskThreadB, "run.updated"));

      const snapshots = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      const rows = snapshots.flatMap((event) => (event.type === "snapshot" ? event.rows : []));
      expect(
        rows.map((row) => `${row.environmentId}:${row.taskId ?? row.threadId}`).toSorted(),
      ).toEqual(
        [
          `${holderA}:a-task`,
          `${holderA}:${adhocThreadA}`,
          `${holderB}:b-task`,
          `${holderB}:${adhocThreadB}`,
        ].toSorted(),
      );
      const byId = new Map(rows.map((row) => [row.taskId ?? row.threadId, row] as const));
      expect(byId.get("a-task")?.phase).toBe("working");
      expect(byId.get(adhocThreadA)?.needsYou).toBe(true);
      expect(byId.get(adhocThreadA)?.phase).toBe("stuck");
      expect(byId.get("b-task")?.phase).toBe("done");
      const snapshotRevision = snapshots[0]?.type === "snapshot" ? snapshots[0].revision : 0;
      expect(byId.get("a-task")).toMatchObject({
        title: "A".repeat(200),
        reason: "E".repeat(200),
        lastProgress: "P".repeat(120),
      });
      expect(JSON.stringify(rows)).not.toContain("TRANSCRIPT_SENTINEL_DIFF");
      expect(JSON.stringify(byId.get("a-task")).length).toBeLessThan(1500);
      yield* a.reporter.handle(fakeEvent(taskThreadA, "run.updated"));
      const unchanged = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      expect(unchanged[0]?.type === "snapshot" ? unchanged[0].revision : -1).toBe(snapshotRevision);

      const live = yield* coordinatorSummary.subscribe({ cursor: snapshotRevision });
      yield* Ref.update(aShells, (map) => {
        const next = new Map(map);
        next.set(taskThreadA, shell(taskThreadA, "completed", { title: "A 的任务" }));
        return next;
      });
      yield* a.reporter.handle(fakeEvent(taskThreadA, "run.updated"));
      const liveEvents = yield* Stream.runCollect(live.pipe(Stream.take(1)));
      expect(liveEvents[0]?.type).toBe("upsert");
      if (liveEvents[0]?.type === "upsert") {
        expect(liveEvents[0].row.taskId).toBe("a-task");
        expect(liveEvents[0].row.phase).toBe("done");
        expect(liveEvents[0].row.environmentId).toBe(holderA);
      }

      const live2 = yield* coordinatorSummary.subscribe({
        cursor: liveEvents[0]?.type === "upsert" ? liveEvents[0].revision : snapshotRevision,
      });
      yield* a.reporter.handle(fakeEvent(adhocThreadA, "thread.deleted"));
      const tombstones = yield* Stream.runCollect(live2.pipe(Stream.take(1)));
      expect(tombstones[0]?.type).toBe("tombstone");
      if (tombstones[0]?.type === "tombstone") {
        expect(tombstones[0].key.threadId).toBe(adhocThreadA);
        expect(tombstones[0].key.environmentId).toBe(holderA);
      }

      // node-b stops heartbeating; only its rows turn stale.
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        INSERT INTO fleet_environment_heartbeats (environment_id, last_seen) VALUES
          (${holderA}, '2999-01-01T00:00:00.000Z'),
          (${holderB}, '1970-01-01T00:00:00.000Z')`;
      yield* TestClock.adjust("100 seconds");
      yield* coordinatorSummary.sweepStale;
      const staleSnapshot = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      const staleRows = staleSnapshot.flatMap((event) =>
        event.type === "snapshot" ? event.rows : [],
      );
      expect(staleRows.find((row) => row.taskId === "a-task")?.stale).toBe(false);
      expect(staleRows.find((row) => row.taskId === "b-task")?.stale).toBe(false);
      expect(staleRows.find((row) => row.threadId === adhocThreadB)).toMatchObject({
        stale: true,
        staleReason: "environment offline",
      });
      yield* Context.get(summaryContext, SqlClient.SqlClient)`
        UPDATE fleet_environment_heartbeats SET last_seen = '2999-01-01T00:00:00.000Z'
        WHERE environment_id = ${holderB}`;
      yield* coordinatorSummary.sweepStale;
      const recovered = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      expect(
        recovered
          .flatMap((event) => (event.type === "snapshot" ? event.rows : []))
          .every((row) => !row.stale),
      ).toBe(true);

      // Ad hoc rows disappear on completion; task rows age past retention.
      yield* Ref.update(bShells, (map) => {
        const next = new Map(map);
        next.set(adhocThreadB, shell(adhocThreadB, "completed", { title: "B 的随手活" }));
        return next;
      });
      yield* b.reporter.handle(fakeEvent(adhocThreadB, "run.updated"));
      const doneCursor = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      const cleanupLive = yield* coordinatorSummary.subscribe({
        cursor: doneCursor[0]?.type === "snapshot" ? doneCursor[0].revision : 0,
      });
      yield* TestClock.adjust("25 hours");
      yield* coordinatorSummary.cleanupDone;
      const cleanupEvents = yield* Stream.runCollect(cleanupLive.pipe(Stream.take(2)));
      expect(cleanupEvents.every((event) => event.type === "tombstone")).toBe(true);
      expect(
        cleanupEvents
          .map((event) => (event.type === "tombstone" ? event.key.threadId : ""))
          .toSorted(),
      ).toEqual([taskThreadA, taskThreadB].toSorted());
      const empty = yield* Stream.runCollect(
        (yield* coordinatorSummary.subscribe({})).pipe(Stream.take(1)),
      );
      expect(empty.flatMap((event) => (event.type === "snapshot" ? event.rows : []))).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("没有协调者链接的 track 只留状态，handle 不发任何请求", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map([[ThreadId.make("orphan"), shell(ThreadId.make("orphan"), "running")]]),
      );
      const node = yield* linkingEnvironment(nodeA, shells);
      yield* node.reporter.trackAdhoc(ThreadId.make("orphan"), coordinator.environmentId);
      // 未 linkTo：resolve 失败被吞，handle 正常返回。
      yield* node.reporter.handle(fakeEvent(ThreadId.make("orphan"), "run.updated"));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "registration publishes bounded fields; failed writes and tombstones remain pending",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const summaryContext = yield* FleetSummary.layerForTest().pipe(Layer.build);
        const summary = Context.get(summaryContext, FleetSummary.FleetSummary);
        const threadId = ThreadId.make("delivery-regression");
        const current = shell(threadId, "running", {
          title: "T".repeat(240),
          lastError: "E".repeat(240),
          latestVisibleMessage: {
            text: "P".repeat(180),
          } as OrchestrationV2ThreadShell["latestVisibleMessage"],
        });
        const currentShell = yield* Ref.make(current);
        const heartbeats = yield* Ref.make<
          Array<{ environmentId: string; arguments: Record<string, unknown> }>
        >([]);
        const failure = yield* Ref.make<"invalid_request" | "orchestration_error" | null>(
          "invalid_request",
        );
        const reporterContext = yield* FleetSummaryReporter.layerForTest().pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              localReporterDependencies,
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Ref.get(currentShell),
                listActiveShellIndex: () => Effect.succeed([]),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (request) =>
                  Effect.gen(function* () {
                    if (request.tool === "fleet_heartbeat") {
                      yield* Ref.update(heartbeats, (items) => [
                        ...items,
                        { environmentId: request.environmentId, arguments: request.arguments },
                      ]);
                      return yield* decodeHeartbeatResult(
                        request.success,
                        request.arguments.sequence,
                      ).pipe(Effect.orDie);
                    }
                    const code = yield* Ref.get(failure);
                    if (code !== null)
                      return yield* new OrchestratorMcpFailure({ code, message: "unavailable" });
                    const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
                    const result = yield* summary.report("executor", input).pipe(Effect.orDie);
                    return yield* decodePeerResult(request.success, result).pipe(Effect.orDie);
                  }),
              }),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
        yield* reporter.start();
        yield* TestClock.adjust("5 seconds");
        const snapshot = () =>
          Effect.gen(function* () {
            const events = yield* Stream.runCollect(
              (yield* summary.subscribe({})).pipe(Stream.take(1)),
            );
            const event = events[0];
            if (event?.type !== "snapshot") throw new Error("Expected snapshot");
            return event;
          });

        yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
        expect((yield* snapshot()).rows).toEqual([]);
        yield* Ref.set(failure, null);
        // The unchanged shell must still be eligible after a rejected send.
        yield* TestClock.adjust("5 seconds");
        const sent = yield* snapshot();
        expect(sent.rows).toHaveLength(1);
        expect(sent.rows[0]).toMatchObject({
          title: "T".repeat(200),
          reason: "E".repeat(200),
          lastProgress: "P".repeat(120),
          phase: "working",
        });
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        expect((yield* snapshot()).revision).toBe(sent.revision);
        // A missed event still converges from the current projection on the next tick.
        yield* Ref.set(currentShell, { ...current, title: "Changed without an event" });
        yield* TestClock.adjust("5 seconds");
        expect((yield* snapshot()).rows[0]?.title).toBe("Changed without an event");

        yield* Ref.set(failure, "orchestration_error");
        yield* reporter.handle(fakeEvent(threadId, "thread.archived"));
        expect((yield* snapshot()).rows).toHaveLength(1);
        yield* Ref.set(failure, null);
        yield* TestClock.adjust("5 seconds");
        expect((yield* snapshot()).rows).toEqual([]);
        // A successful tombstone really unregisters; a later event cannot resurrect it.
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        expect((yield* snapshot()).rows).toEqual([]);

        yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
        yield* TestClock.adjust("5 seconds");
        expect((yield* snapshot()).rows).toHaveLength(1);
        yield* reporter.handle(fakeEvent(threadId, "thread.deleted"));
        expect((yield* snapshot()).rows).toEqual([]);
        // The later permanent delete finds nothing left to tombstone.
        yield* reporter.handle(fakeEvent(threadId, "thread.purged"));
        expect((yield* snapshot()).rows).toEqual([]);
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        expect((yield* snapshot()).rows).toEqual([]);

        // Registration itself publishes an existing shell without waiting for another event.
        yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
        yield* TestClock.adjust("30 seconds");
        expect((yield* Ref.get(heartbeats)).at(-1)).toMatchObject({
          environmentId: "coordinator",
          arguments: { leases: [] },
        });
        expect((yield* snapshot()).rows).toHaveLength(1);

        // A leased task renews its claim on every heartbeat.
        const coordinatorSql = Context.get(summaryContext, SqlClient.SqlClient);
        yield* coordinatorSql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
        yield* coordinatorSql`
          INSERT INTO node_claims (fleet_id, repo, issue, task_id, claimed_by, holder_environment,
            lease_until, executor, state, fencing, attempt, claim_idempotency_key)
          VALUES ('coordinator', 'example/one', 7, 't-1', 'session-a', 'executor',
            '2999-01-01T00:00:00.000Z', 'fleet', 'running', '2', 2, 'fixture')`;
        const taskThread = ThreadId.make("leased-task");
        yield* Ref.set(currentShell, shell(taskThread, "running", { title: "Leased" }));
        yield* reporter.trackTask(taskThread, {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "t-1",
          attempt: 2,
          fencing: "2",
        });
        yield* TestClock.adjust("30 seconds");
        const lastBeat = (yield* Ref.get(heartbeats)).at(-1);
        expect(lastBeat?.arguments.leases).toEqual([
          { repo: "example/one", issue: 7, taskId: "t-1", attempt: 2, fencing: "2" },
        ]);
        // Heartbeats carry the newest coordinator term this machine knows.
        const terms = Context.get(reporterContext, CoordinatorTerm.CoordinatorTerm);
        expect((yield* terms.observe("fleet", 4, "coordinator"))._tag).toBe("current");
        yield* TestClock.adjust("30 seconds");
        expect((yield* Ref.get(heartbeats)).at(-1)?.arguments.term).toBe(4);
        yield* coordinatorSql`DELETE FROM fleet_summary_rows WHERE thread_id = ${taskThread}`;
        yield* TestClock.adjust("30 seconds");
        expect((yield* snapshot()).rows.find((row) => row.threadId === taskThread)).toBeUndefined();
      }),
    ),
);

it.effect("file-backed registrations survive reconstruction and update the original row", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-reporter-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("persisted-registration");
      const current = yield* Ref.make(shell(threadId, "running"));
      const calls = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const fail = yield* Ref.make(false);
      const initialSent = yield* Deferred.make<void>();
      const summaryContext = yield* FleetSummary.layerForTest().pipe(Layer.build);
      const summary = Context.get(summaryContext, FleetSummary.FleetSummary);
      const summarySql = Context.get(summaryContext, SqlClient.SqlClient);
      const deps = Layer.mergeAll(
        Scheduler.layer,
        localReporterDependencies,
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Ref.get(current),
          listActiveShellIndex: () => Effect.succeed([]),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (request) =>
            Effect.gen(function* () {
              if (request.tool === "fleet_heartbeat") {
                if (yield* Ref.get(fail))
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "offline",
                  });
                return yield* decodeHeartbeatResult(
                  request.success,
                  request.arguments.sequence,
                ).pipe(Effect.orDie);
              }
              if (yield* Ref.get(fail))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "offline",
                });
              const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
              yield* Ref.update(calls, (items) => [...items, input]);
              const result = yield* summary.report("executor", input).pipe(Effect.orDie);
              yield* Deferred.succeed(initialSent, undefined);
              return yield* decodePeerResult(request.success, result).pipe(Effect.orDie);
            }),
        }),
      );
      const build = () =>
        FleetSummaryReporter.layerForTest(filename).pipe(
          Layer.provide(deps),
          Layer.fresh,
          Layer.build,
        );
      // Each build has a fresh service; only the file carries registrations across scopes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* build();
          const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
          yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
          yield* Deferred.await(initialSent);
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* build();
          const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          expect(yield* Ref.get(calls)).toHaveLength(1);
          // Heartbeats never resend unchanged rows, even after remote cleanup or recovery.
          yield* summarySql`DELETE FROM fleet_summary_rows WHERE thread_id = ${threadId}`;
          yield* reporter.start();
          yield* TestClock.adjust("5 seconds");
          expect(yield* Ref.get(calls)).toHaveLength(1);
          expect(yield* summarySql`SELECT thread_id FROM fleet_summary_rows`).toEqual([]);
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          yield* TestClock.adjust("30 seconds");
          expect(yield* Ref.get(calls)).toHaveLength(1);
          yield* Ref.set(fail, true);
          yield* TestClock.adjust("30 seconds");
          expect(yield* Ref.get(calls)).toHaveLength(1);
          yield* Ref.set(fail, false);
          yield* TestClock.adjust("30 seconds");
          expect(yield* Ref.get(calls)).toHaveLength(1);
          expect(yield* summarySql`SELECT thread_id FROM fleet_summary_rows`).toEqual([]);
          yield* Ref.set(current, shell(threadId, "running", { title: "Changed after restart" }));
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          expect(yield* Ref.get(calls)).toHaveLength(2);
          expect((yield* Ref.get(calls))[1]).toMatchObject({
            type: "upsert-adhoc",
            threadId,
            title: "Changed after restart",
          });
          expect(yield* summarySql`SELECT thread_id, title FROM fleet_summary_rows`).toEqual([
            { thread_id: threadId, title: "Changed after restart" },
          ]);
          yield* Ref.set(fail, true);
          yield* reporter.untrack(threadId);
        }),
      );
      yield* Ref.set(fail, false);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(yield* build(), FleetSummaryReporter.FleetSummaryReporter);
          yield* reporter.start();
          yield* TestClock.adjust("5 seconds");
          expect((yield* Ref.get(calls)).at(-1)).toMatchObject({ type: "delete-adhoc", threadId });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a failed event subscription is reopened instead of silently stopping", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const subscriptions = yield* Ref.make(0);
      const streamDomainEvents = Stream.suspend(() =>
        Stream.unwrap(
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(subscriptions, (n) => n + 1);
            return count === 1 ? Stream.die("controlled subscription failure") : Stream.never;
          }),
        ),
      );
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            localReporterDependencies,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          ),
        ),
        Layer.build,
      );
      yield* Context.get(context, FleetSummaryReporter.FleetSummaryReporter).start();
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(subscriptions)).toBeGreaterThanOrEqual(2);
    }),
  ),
);

it.effect(
  "self-coordination registers locally, heartbeats itself, and sweeps ad hoc sessions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const selfId = EnvironmentId.make("self");
        const summaryContext = yield* FleetSummary.layerForTest(
          "file:fleet-self?mode=memory&cache=shared",
        ).pipe(Layer.build);
        const summary = Context.get(summaryContext, FleetSummary.FleetSummary);
        const claimsContext = yield* FleetClaims.layerForTest(
          "file:fleet-self?mode=memory&cache=shared",
          selfId,
        ).pipe(Layer.build);
        const localThread = ThreadId.make("local-thread");
        const live = yield* Ref.make(true);
        const trashed = yield* Ref.make(false);
        const peerCalls = yield* Ref.make(0);
        const reporterContext = yield* FleetSummaryReporter.layerForTest().pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(selfId),
              }),
              Layer.succeedContext(summaryContext),
              Layer.succeedContext(claimsContext),
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () =>
                  Effect.map(Ref.get(live), (value) =>
                    shell(localThread, value ? "running" : "idle"),
                  ),
                listActiveShellIndex: () =>
                  Effect.map(Effect.all([Ref.get(live), Ref.get(trashed)]), ([mayBeLive, gone]) =>
                    gone
                      ? []
                      : [{ id: localThread, mayBeLive } as ProjectionStore.ActiveShellIndexEntry],
                  ),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                list: Effect.succeed([] as ReadonlyArray<PeerLinkSummary>),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: () => Ref.updateAndGet(peerCalls, (n) => n + 1).pipe(Effect.as({})),
              }),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
        yield* reporter.start();
        yield* TestClock.adjust("30 seconds");

        // The local thread became an ad hoc row in this environment's own summary.
        const events = yield* Stream.runCollect(
          (yield* summary.subscribe({})).pipe(Stream.take(1)),
        );
        if (events[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(events[0].rows).toEqual([
          expect.objectContaining({
            environmentId: selfId,
            threadId: localThread,
            phase: "working",
          }),
        ]);
        // It heartbeated itself, so its row never sweeps stale while the server lives.
        yield* TestClock.adjust("10 minutes");
        yield* summary.sweepStale;
        const later = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        if (later[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(later[0].rows[0]?.stale).toBe(false);
        // Nothing was routed over a peer link.
        expect(yield* Ref.get(peerCalls)).toBe(0);

        // A shell update flows to the self row too.
        yield* reporter.handle(fakeEvent(localThread, "run.updated"));
        const updated = yield* Stream.runCollect(
          (yield* summary.subscribe({})).pipe(Stream.take(1)),
        );
        if (updated[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(updated[0].rows).toHaveLength(1);
        yield* Ref.set(live, false);
        yield* reporter.handle(fakeEvent(localThread, "run.updated"));
        const ended = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        if (ended[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(ended[0].rows).toEqual([]);
        yield* TestClock.adjust("5 seconds");
        const afterSweep = yield* Stream.runCollect(
          (yield* summary.subscribe({})).pipe(Stream.take(1)),
        );
        if (afterSweep[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(afterSweep[0].rows).toEqual([]);

        // Moving a live thread to the trash removes its row at once; restoring brings it back.
        yield* Ref.set(live, true);
        yield* TestClock.adjust("5 seconds");
        const back = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        if (back[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(back[0].rows).toHaveLength(1);
        yield* Ref.set(trashed, true);
        yield* reporter.handle(fakeEvent(localThread, "thread.deleted"));
        const trashedRows = yield* Stream.runCollect(
          (yield* summary.subscribe({})).pipe(Stream.take(1)),
        );
        if (trashedRows[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(trashedRows[0].rows).toEqual([]);
        yield* Ref.set(trashed, false);
        yield* reporter.handle(fakeEvent(localThread, "thread.restored"));
        yield* TestClock.adjust("5 seconds");
        const restored = yield* Stream.runCollect(
          (yield* summary.subscribe({})).pipe(Stream.take(1)),
        );
        if (restored[0]?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(restored[0].rows).toEqual([
          expect.objectContaining({ environmentId: selfId, threadId: localThread }),
        ]);
      }),
    ),
);

it.effect("converting an ad hoc registration deletes it before publishing the task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("conversion");
      const reports = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const adhocSent = yield* Deferred.make<void>();
      const taskSent = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
                  yield* Ref.update(reports, (items) => [...items, input]);
                  if (input.type === "upsert-adhoc") yield* Deferred.succeed(adhocSent, undefined);
                  if (input.type === "upsert-task") yield* Deferred.succeed(taskSent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const coordinatorId = EnvironmentId.make("coordinator");
      yield* reporter.trackAdhoc(threadId, coordinatorId);
      yield* Deferred.await(adhocSent);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.trackTask(threadId, {
        fleetId: coordinatorId,
        repo: "example/one",
        issue: 7,
        taskId: "task",
        attempt: 1,
        fencing: "1",
      });
      yield* Deferred.await(taskSent);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect((yield* Ref.get(reports)).map((input) => input.type)).toEqual([
        "upsert-adhoc",
        "delete-adhoc",
        "upsert-task",
      ]);
    }),
  ),
);

it.effect("a delayed ad hoc acknowledgement cannot overwrite a task registration", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("delayed-conversion");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const taskSent = yield* Deferred.make<void>();
      const calls = yield* Ref.make<Array<string>>([]);
      const rejectDelete = yield* Ref.make(true);
      const deleted = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
                  yield* Ref.update(calls, (items) => [...items, input.type]);
                  if (input.type === "upsert-task") yield* Deferred.succeed(taskSent, undefined);
                  if (input.type === "delete-adhoc" && (yield* Ref.get(rejectDelete))) {
                    yield* Deferred.succeed(deleted, undefined);
                    return yield* new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "offline",
                    });
                  }
                  if (input.type === "upsert-adhoc") {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(release);
                  }
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const coordinatorId = EnvironmentId.make("coordinator");
      const initial = yield* Effect.forkChild(reporter.trackAdhoc(threadId, coordinatorId));
      yield* Deferred.await(entered);
      const task = yield* Effect.forkChild(
        reporter.trackTask(threadId, {
          fleetId: coordinatorId,
          repo: "example/one",
          issue: 7,
          taskId: "task",
          attempt: 1,
          fencing: "1",
        }),
      );
      yield* Fiber.join(task);
      expect(yield* Ref.get(calls)).toEqual(["upsert-adhoc"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(initial);
      yield* Deferred.await(deleted);
      yield* Ref.set(rejectDelete, false);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* Deferred.await(taskSent);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(yield* Ref.get(calls)).toEqual([
        "upsert-adhoc",
        "delete-adhoc",
        "delete-adhoc",
        "upsert-task",
      ]);
    }),
  ),
);

it.effect("lease rejection remains stopped across repeated registration and heartbeats", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("lost-lease");
      const calls = yield* Ref.make(0);
      const rejected = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: () =>
                Ref.update(calls, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(rejected, undefined)),
                  Effect.andThen(
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "fleet-summary:lease-required",
                      }),
                    ),
                  ),
                ),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const claim = {
        fleetId: "coordinator",
        repo: "example/one",
        issue: 7,
        taskId: "task",
        holder: "holder",
        attempt: 1,
        fencing: "1",
        leaseUntil: "2999-01-01T00:00:00.000Z",
      };
      yield* reporter.trackTask(threadId, claim);
      yield* Deferred.await(rejected);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.trackTask(threadId, claim);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(yield* Ref.get(calls)).toBe(1);
    }),
  ),
);

it.effect("negative heartbeat outcomes stop only the matching leased registration", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls = yield* Ref.make<Array<string>>([]);
      const threadIds = ["taken-over", "released", "expired"].map((id) => ThreadId.make(id));
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(shell(id, "running")),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  yield* Ref.update(calls, (items) => [...items, request.tool]);
                  if (request.tool === "fleet_heartbeat") {
                    const leases = request.arguments.leases as ReadonlyArray<{
                      repo: string;
                      issue: number;
                      taskId: string;
                      attempt: number;
                    }>;
                    return yield* decodeHeartbeat({
                      sequence: request.arguments.sequence,
                      results: leases.map((lease) => ({
                        ...lease,
                        outcome: lease.taskId,
                        claim: null,
                      })),
                    }).pipe(Effect.orDie);
                  }
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      for (const threadId of threadIds) {
        yield* reporter.trackTask(threadId, {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: threadId,
          attempt: 1,
          fencing: "1",
        });
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      }
      yield* reporter.start();
      yield* TestClock.adjust("30 seconds");
      const before = yield* Ref.get(calls);
      for (const threadId of threadIds) yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* TestClock.adjust("30 seconds");
      expect(yield* Ref.get(calls)).toEqual(before);
    }),
  ),
);

it.effect("a local lease-required response stops subsequent task reports", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("local-lost");
      const writes = yield* Ref.make(0);
      const self = EnvironmentId.make("self");
      const status = yield* Ref.make<OrchestrationV2ThreadShell["status"]>("running");
      const rejected = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(self),
            }),
            Layer.mock(FleetClaims.FleetClaims)({
              release: () => Effect.succeed({ outcome: "released", claim: null }),
            }),
            Layer.mock(FleetSummary.FleetSummary)({
              report: () =>
                Ref.update(writes, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(rejected, undefined)),
                  Effect.andThen(
                    Effect.fail(
                      new FleetSummaryError({ reason: "lease-required", message: "lost" }),
                    ),
                  ),
                ),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.map(Ref.get(status), (value) => shell(threadId, value)),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const claim = {
        fleetId: self,
        repo: "example/one",
        issue: 7,
        taskId: "task",
        holder: "holder",
        attempt: 1,
        fencing: "1",
        leaseUntil: "2999-01-01T00:00:00.000Z",
      };
      yield* reporter.trackTask(threadId, claim);
      yield* Deferred.await(rejected);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.trackTask(threadId, claim);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(yield* Ref.get(writes)).toBe(1);
      yield* Ref.set(status, "completed");
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(yield* Ref.get(writes)).toBe(2);
    }),
  ),
);

it.effect("a pending remote task suppresses local ad hoc registration", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const self = EnvironmentId.make("self");
      const blocker = ThreadId.make("lane-blocker");
      const threadId = ThreadId.make("pending-remote-task");
      const entered = yield* Deferred.make<void>();
      const unblock = yield* Deferred.make<void>();
      const taskSent = yield* Deferred.make<void>();
      const localReports = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(self),
            }),
            Layer.mock(FleetClaims.FleetClaims)({}),
            Layer.mock(FleetSummary.FleetSummary)({
              report: (_id, input) =>
                Effect.gen(function* () {
                  yield* Ref.update(localReports, (items) => [...items, input]);
                  if (input.type === "upsert-adhoc" && input.threadId === blocker) {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(unblock);
                  }
                  return { revision: 1, changed: true };
                }),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(shell(id, "running")),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(taskSent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackAdhoc(blocker, self);
      yield* Deferred.await(entered);
      yield* reporter.trackTask(threadId, {
        fleetId: "remote",
        repo: "example/one",
        issue: 7,
        taskId: "task",
        attempt: 1,
        fencing: "1",
      });
      yield* reporter.trackAdhoc(threadId, self);
      yield* Deferred.succeed(unblock, undefined);
      yield* Deferred.await(taskSent);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(
        (yield* Ref.get(localReports)).filter(
          (item) => "threadId" in item && item.threadId === threadId,
        ),
      ).toEqual([]);
    }),
  ),
);

it.effect("a failed release remains nonrenewable after reporter reconstruction", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-finish-restart-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("finish-restart");
      const status = yield* Ref.make<OrchestrationV2ThreadShell["status"]>("running");
      const sent = yield* Deferred.make<void>();
      const beats = yield* Ref.make<Array<ReadonlyArray<unknown>>>([]);
      const deps = Layer.mergeAll(
        localReporterDependencies,
        Scheduler.layer,
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.map(Ref.get(status), (value) => shell(threadId, value)),
          listActiveShellIndex: () => Effect.succeed([]),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (request) =>
            Effect.gen(function* () {
              if (request.tool === "fleet_release")
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "offline",
                });
              if (request.tool === "fleet_heartbeat") {
                yield* Ref.update(beats, (items) => [
                  ...items,
                  request.arguments.leases as ReadonlyArray<unknown>,
                ]);
                return yield* decodeHeartbeatResult(
                  request.success,
                  request.arguments.sequence,
                ).pipe(Effect.orDie);
              }
              yield* Deferred.succeed(sent, undefined);
              return yield* decodePeerResult(request.success, { revision: 1, changed: true }).pipe(
                Effect.orDie,
              );
            }),
        }),
      );
      const build = () =>
        FleetSummaryReporter.layerForTest(filename).pipe(
          Layer.provide(deps),
          Layer.fresh,
          Layer.build,
        );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(yield* build(), FleetSummaryReporter.FleetSummaryReporter);
          yield* reporter.trackTask(threadId, {
            fleetId: "remote",
            repo: "example/one",
            issue: 7,
            taskId: "task",
            attempt: 1,
            fencing: "1",
          });
          yield* Deferred.await(sent);
          yield* Ref.set(status, "completed");
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(yield* build(), FleetSummaryReporter.FleetSummaryReporter);
          yield* reporter.start();
          yield* TestClock.adjust("30 seconds");
          expect((yield* Ref.get(beats)).every((leases) => leases.length === 0)).toBe(true);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a remote task removes the local ad hoc row and prevents its recreation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const self = EnvironmentId.make("self");
      const threadId = ThreadId.make("remote-task-local-sweep");
      const localReports = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const remoteReports = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const localSent = yield* Deferred.make<void>();
      const remoteSent = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(self),
            }),
            Layer.mock(FleetClaims.FleetClaims)({
              heartbeat: (_id, input) => Effect.succeed({ sequence: input.sequence, results: [] }),
            }),
            Layer.mock(FleetSummary.FleetSummary)({
              report: (_id, input) =>
                Ref.update(localReports, (items) => [...items, input]).pipe(
                  Effect.tap(() =>
                    input.type === "upsert-adhoc"
                      ? Deferred.succeed(localSent, undefined)
                      : Effect.void,
                  ),
                  Effect.as({ revision: 1, changed: true }),
                ),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
              listActiveShellIndex: () =>
                Effect.succeed([
                  { id: threadId, mayBeLive: true } as ProjectionStore.ActiveShellIndexEntry,
                ]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  if (request.tool === "fleet_heartbeat")
                    return yield* decodeHeartbeatResult(
                      request.success,
                      request.arguments.sequence,
                    ).pipe(Effect.orDie);
                  const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
                  yield* Ref.update(remoteReports, (items) => [...items, input]);
                  yield* Deferred.succeed(remoteSent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackAdhoc(threadId, self);
      yield* Deferred.await(localSent);
      yield* reporter.trackTask(threadId, {
        fleetId: "remote",
        repo: "example/one",
        issue: 7,
        taskId: "task",
        attempt: 1,
        fencing: "1",
      });
      yield* Deferred.await(remoteSent);
      yield* reporter.start();
      yield* TestClock.adjust("10 seconds");
      expect((yield* Ref.get(localReports)).map((item) => item.type)).toEqual([
        "upsert-adhoc",
        "delete-adhoc",
      ]);
      expect((yield* Ref.get(remoteReports)).map((item) => item.type)).toEqual(["upsert-task"]);
    }),
  ),
);

it.effect(
  "done releases the fenced lease before reporting and never renews after a release failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("finish-task");
        const status = yield* Ref.make<OrchestrationV2ThreadShell["status"]>("running");
        const calls = yield* Ref.make<Array<{ tool: string; arguments: Record<string, unknown> }>>(
          [],
        );
        const firstReport = yield* Deferred.make<void>();
        const failRelease = yield* Ref.make(true);
        const context = yield* FleetSummaryReporter.layerForTest().pipe(
          Layer.provide(
            Layer.mergeAll(
              localReporterDependencies,
              Scheduler.layer,
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () =>
                  Effect.map(Ref.get(status), (value) => shell(threadId, value)),
                listActiveShellIndex: () => Effect.succeed([]),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (request) =>
                  Effect.gen(function* () {
                    yield* Ref.update(calls, (items) => [
                      ...items,
                      { tool: request.tool, arguments: request.arguments },
                    ]);
                    if (request.tool === "fleet_heartbeat")
                      return yield* decodeHeartbeatResult(
                        request.success,
                        request.arguments.sequence,
                      ).pipe(Effect.orDie);
                    if (request.tool === "fleet_release") {
                      if (yield* Ref.get(failRelease))
                        return yield* new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: "offline",
                        });
                      return yield* decodeLeaseResult(request.success, "released").pipe(
                        Effect.orDie,
                      );
                    }
                    yield* Deferred.succeed(firstReport, undefined);
                    return yield* decodePeerResult(request.success, {
                      revision: 1,
                      changed: true,
                    }).pipe(Effect.orDie);
                  }),
              }),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
        yield* reporter.trackTask(threadId, {
          fleetId: "remote",
          repo: "example/one",
          issue: 7,
          taskId: "task",
          attempt: 2,
          fencing: "fence-2",
        });
        yield* Deferred.await(firstReport);
        yield* Ref.set(status, "completed");
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        yield* reporter.start();
        yield* TestClock.adjust("30 seconds");
        const failedCalls = yield* Ref.get(calls);
        expect(failedCalls.filter((call) => call.tool === "fleet_release").length).toBeGreaterThan(
          0,
        );
        expect(
          failedCalls
            .filter((call) => call.tool === "fleet_heartbeat")
            .every((call) => (call.arguments.leases as ReadonlyArray<unknown>).length === 0),
        ).toBe(true);
        yield* Ref.set(failRelease, false);
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
        const allCalls = yield* Ref.get(calls);
        const releaseIndex = allCalls.findLastIndex((call) => call.tool === "fleet_release");
        expect(allCalls[releaseIndex]?.arguments).toMatchObject({
          repo: "example/one",
          issue: 7,
          taskId: "task",
          attempt: 2,
          fencing: "fence-2",
          idempotencyKey: expect.any(String),
        });
        expect(allCalls[releaseIndex + 1]).toMatchObject({
          tool: "fleet_summary_report",
          arguments: { sessionRun: "completed" },
        });
        yield* TestClock.adjust("30 seconds");
        expect(
          (yield* Ref.get(calls))
            .filter((call) => call.tool === "fleet_heartbeat")
            .every((call) => (call.arguments.leases as ReadonlyArray<unknown>).length === 0),
        ).toBe(true);
      }),
    ),
);

it.effect("a live-index false positive with an idle shell is not registered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("idle-index");
      const writes = yield* Ref.make(0);
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("self")),
            }),
            Layer.mock(FleetClaims.FleetClaims)({
              heartbeat: (_id, input) => Effect.succeed({ sequence: input.sequence, results: [] }),
            }),
            Layer.mock(FleetSummary.FleetSummary)({
              report: () =>
                Ref.update(writes, (n) => n + 1).pipe(Effect.as({ revision: 1, changed: true })),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "idle")),
              listActiveShellIndex: () =>
                Effect.succeed([
                  { id: threadId, mayBeLive: true } as ProjectionStore.ActiveShellIndexEntry,
                ]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.start();
      yield* TestClock.adjust("15 seconds");
      expect(yield* Ref.get(writes)).toBe(0);
    }),
  ),
);

it.effect("repeated identical registrations do not write their database row", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-registration-writes-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("unchanged-registration");
      const sent = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(sent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackAdhoc(threadId, EnvironmentId.make("remote"));
      yield* Deferred.await(sent);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      const observer = new NodeSqlite.DatabaseSync(filename);
      observer.exec("CREATE TABLE reporter_writes (n INTEGER NOT NULL)");
      observer.exec(
        "CREATE TRIGGER count_registration_update AFTER UPDATE ON fleet_summary_registrations BEGIN INSERT INTO reporter_writes VALUES (1); END",
      );
      yield* reporter.trackAdhoc(threadId, EnvironmentId.make("remote"));
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect(observer.prepare("SELECT * FROM reporter_writes").all()).toEqual([]);
      observer.close();
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("heartbeat transport or proof errors do not mark a lease lost", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("unconfirmed-proof");
      const title = yield* Ref.make("before");
      const reports = yield* Ref.make<Array<FleetSummaryReportInput>>([]);
      const sent = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () =>
                Effect.map(Ref.get(title), (value) => shell(threadId, "running", { title: value })),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  if (request.tool === "fleet_heartbeat")
                    return yield* new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "proof failed",
                    });
                  const input = yield* decodeSummaryReport(request.arguments).pipe(Effect.orDie);
                  yield* Ref.update(reports, (items) => [...items, input]);
                  yield* Deferred.succeed(sent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(threadId, {
        fleetId: "remote",
        repo: "example/one",
        issue: 7,
        taskId: "task",
        attempt: 1,
        fencing: "1",
      });
      yield* Deferred.await(sent);
      yield* reporter.start();
      yield* TestClock.adjust("30 seconds");
      yield* Ref.set(title, "after");
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      expect((yield* Ref.get(reports)).at(-1)).toMatchObject({
        type: "upsert-task",
        title: "after",
      });
    }),
  ),
);

it.effect("pending request reports needsYou only for blocking approvals", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const summaryContext = yield* FleetSummary.layerForTest().pipe(Layer.build);
      const summary = Context.get(summaryContext, FleetSummary.FleetSummary);
      const cases = [
        { kind: "command", needsYou: true },
        { kind: "file-read", needsYou: true },
        { kind: "file-change", needsYou: true },
        { kind: "permission", needsYou: true },
        { kind: "mcp-elicitation", needsYou: true },
        { kind: "dynamic_tool_call", needsYou: false },
        { kind: "user_input", needsYou: false },
        { kind: "auth_refresh", needsYou: false },
      ] as const;
      const shells = yield* Ref.make(
        new Map(
          cases.map(({ kind }) => {
            const threadId = ThreadId.make(`pending-${kind}`);
            return [
              threadId,
              shell(threadId, "waiting", {
                pendingRuntimeRequest: {
                  id: `request-${kind}` as never,
                  kind,
                  createdAt: at,
                },
              }),
            ] as const;
          }),
        ),
      );
      const reporterContext = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId: ThreadId) =>
                Effect.map(Ref.get(shells), (map) => map.get(threadId) ?? null),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: Effect.fn(function* (
                request: Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0],
              ) {
                const input = yield* decodeSummaryReport(request.arguments);
                const result = yield* summary.report("executor", input);
                return yield* decodePeerResult(request.success, result);
              }, Effect.orDie),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
      const updates = yield* summary.subscribe({ cursor: 0 });
      const received = yield* Effect.forkChild(
        Stream.runCollect(
          updates.pipe(
            Stream.filter((event) => event.type === "upsert"),
            Stream.take(cases.length + 1),
          ),
        ),
      );
      const nonBlocking = ThreadId.make("pending-nonblocking");
      yield* Ref.update(shells, (map) =>
        new Map(map).set(
          nonBlocking,
          shell(nonBlocking, "waiting", {
            pendingRuntimeRequest: {
              id: "request-nonblocking" as never,
              kind: "command",
              createdAt: at,
              blocking: false,
            },
          }),
        ),
      );
      for (const { kind } of cases) {
        const threadId = ThreadId.make(`pending-${kind}`);
        yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
        yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      }
      yield* reporter.trackAdhoc(nonBlocking, EnvironmentId.make("coordinator"));
      yield* reporter.handle(fakeEvent(nonBlocking, "run.updated"));

      const upserts = [...(yield* Fiber.join(received))];
      for (const { kind, needsYou } of cases) {
        const row = upserts.find(
          (event) => event.type === "upsert" && event.row.threadId === `pending-${kind}`,
        );
        expect(row?.type === "upsert" ? row.row.needsYou : undefined, kind).toBe(needsYou);
        expect(row?.type === "upsert" ? row.row.phase : undefined, kind).toBe("stuck");
        expect(row?.type === "upsert" ? row.row.reason : undefined, kind).toBe(`waiting:${kind}`);
      }
      const nonBlockingRow = upserts.find(
        (event) => event.type === "upsert" && event.row.threadId === "pending-nonblocking",
      );
      expect(nonBlockingRow?.type === "upsert" ? nonBlockingRow.row.needsYou : undefined).toBe(
        false,
      );
    }),
  ),
);

it.effect("reports branch from thread shell and HEAD commit from GitVcsDriver", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const summaryContext = yield* FleetSummary.layerForTest().pipe(Layer.build);
      const summary = Context.get(summaryContext, FleetSummary.FleetSummary);
      const threadId = ThreadId.make("git-reported-thread");
      const currentCommit = yield* Ref.make("aaaa1111bbbb2222");
      const currentShell = yield* Ref.make(
        shell(threadId, "running", {
          title: "Remote work",
          branch: "local/118-fleet-row",
          worktreePath: "/work/repo-wt",
        }),
      );
      const reporterContext = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Ref.get(currentShell),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: ({ cwd, revision }) =>
                cwd === "/work/repo-wt" && revision === "HEAD"
                  ? Ref.get(currentCommit).pipe(Effect.map((commitSha) => ({ commitSha })))
                  : Effect.die("unexpected resolveCommit call"),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: Effect.fn(function* (
                request: Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0],
              ) {
                const input = yield* decodeSummaryReport(request.arguments);
                const result = yield* summary.report("executor", input);
                return yield* decodePeerResult(request.success, result);
              }, Effect.orDie),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
      const updates = yield* summary.subscribe({ cursor: 0 });
      const firstRow = yield* Effect.forkChild(
        Stream.runCollect(
          updates.pipe(
            Stream.filter((e) => e.type === "upsert"),
            Stream.take(1),
          ),
        ),
      );
      yield* reporter.trackAdhoc(threadId, EnvironmentId.make("coordinator"));
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      const [first] = [...(yield* Fiber.join(firstRow))];
      expect(first?.type).toBe("upsert");
      if (first?.type === "upsert") {
        expect(first.row.branch).toBe("local/118-fleet-row");
        expect(first.row.commit).toBe("aaaa1111bbbb2222");
      }

      const nextUpdates = yield* summary.subscribe({
        cursor: first?.type === "upsert" ? first.revision : 0,
      });
      const secondRow = yield* Effect.forkChild(
        Stream.runCollect(
          nextUpdates.pipe(
            Stream.filter((e) => e.type === "upsert"),
            Stream.take(1),
          ),
        ),
      );
      yield* Ref.set(currentCommit, "cccc3333dddd4444");
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      const [second] = [...(yield* Fiber.join(secondRow))];
      expect(second?.type).toBe("upsert");
      if (second?.type === "upsert") {
        expect(second.row.branch).toBe("local/118-fleet-row");
        expect(second.row.commit).toBe("cccc3333dddd4444");
      }
    }),
  ),
);

const acceptsProject = (
  id: string,
  identity: { owner?: string; name?: string } | null,
): Project => ({
  id: ProjectId.make(`project:${id}`),
  title: id,
  workspaceRoot: `/ws/${id}`,
  repositoryIdentity:
    identity === null
      ? null
      : {
          canonicalKey: `github.com/${identity.owner ?? "unknown"}/${identity.name ?? "unknown"}`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://github.com/unknown/unknown.git",
          },
          ...(identity.owner === undefined ? {} : { owner: identity.owner }),
          ...(identity.name === undefined ? {} : { name: identity.name }),
        },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-16T00:00:00.000Z" as Project["createdAt"],
  updatedAt: "2026-11-16T00:00:00.000Z" as Project["updatedAt"],
  deletedAt: null,
});

/** One reporter wired to a mock peer client and a project set, on its own shared-memory ledger. */
const acceptsReporterEnvironment = Effect.fn("acceptsReporterEnvironment")(function* (
  memoryName: string,
  projects: ReadonlyArray<Project>,
  heartbeats: Ref.Ref<Array<FleetClaimHeartbeatInput>>,
  assignments?: Ref.Ref<ReadonlyArray<FleetTaskAssignment>>,
  gitReads?: Ref.Ref<number>,
) {
  // Subscribed eagerly, before the reporter exists and before any publish: the
  // subscriptions below forward every event the test publishes, no subscribe race.
  const events = yield* PubSub.unbounded<ApplicationStoredEvent>();
  const eventSubscription = yield* PubSub.subscribe(events);
  const enrichmentChanges =
    yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
  const enrichmentSubscription = yield* PubSub.subscribe(enrichmentChanges);
  const filename = `file:${memoryName}?mode=memory&cache=shared`;
  const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
    Layer.provide(
      Layer.mergeAll(
        Scheduler.layer,
        Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
          // Unbounded and never-ending like the store's live tail; offered rows
          // wait for the watch fiber, so there is no subscribe race.
          streamApplicationEvents: () => Stream.fromSubscription(eventSubscription),
          latestApplicationSequence: Effect.succeed(0),
        } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"]),
        Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
          subscribeChanges: Effect.succeed(enrichmentSubscription),
        } as unknown as ProjectEnrichmentService.ProjectEnrichmentService["Service"]),
        localReporterDependencies,
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
          listActiveShellIndex: () => Effect.succeed([]),
        }),
        Layer.succeed(ProjectService.ProjectService, {
          // Pages like the real service; a project the caller does not skip costs one git read.
          listPage: ({
            cursor,
            limit,
            resolveIdentity,
          }: {
            cursor: number;
            limit: number;
            resolveIdentity?: (project: Project) => boolean;
          }) =>
            Effect.gen(function* () {
              const page = projects.slice(cursor, cursor + limit);
              const reads = page.filter((project) => resolveIdentity?.(project) !== false).length;
              if (gitReads !== undefined) yield* Ref.update(gitReads, (count) => count + reads);
              return {
                projects: page,
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              };
            }),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (request) =>
            Effect.gen(function* () {
              if (request.tool === "fleet_heartbeat") {
                const input = request.arguments as FleetClaimHeartbeatInput;
                yield* Ref.update(heartbeats, (items) => [...items, input]);
                const assigned = assignments === undefined ? [] : yield* Ref.get(assignments);
                return yield* decodeHeartbeat({
                  sequence: input.sequence,
                  results: [],
                  ...(assigned.length === 0 ? {} : { assignments: assigned }),
                }).pipe(Effect.orDie);
              }
              return yield* decodePeerResult(request.success, {
                revision: 1,
                changed: true,
              }).pipe(Effect.orDie);
            }),
        }),
      ),
    ),
    Layer.build,
  );
  const sqlContext = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
  return {
    reporter: Context.get(context, FleetSummaryReporter.FleetSummaryReporter),
    sql: Context.get(sqlContext, SqlClient.SqlClient),
    publishProjectEvent: (type: Parameters<typeof projectEvent>[0]) =>
      PubSub.publish(events, projectEvent(type)),
    publishEnrichmentChange: (workspaceRoot: string, owner: string, name: string) =>
      PubSub.publish(enrichmentChanges, {
        workspaceRoot,
        repositoryIdentityResolved: true,
        enrichment: {
          repositoryIdentity: {
            canonicalKey: `github.com/${owner}/${name}`,
            owner,
            name,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://github.com/${owner}/${name}.git`,
            },
          },
          faviconPath: null,
          repositoryIdentityResolved: true,
        },
      }),
  };
});

it.effect(
  "heartbeat declares the repositories of local projects; term 0 sends nothing, a positive term sends without tracked entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
        const { reporter, sql } = yield* acceptsReporterEnvironment(
          "accepts-declare",
          [
            acceptsProject("p-one", { owner: "example", name: "one" }),
            acceptsProject("p-two", { owner: "other", name: "two" }),
            acceptsProject("p-local", null),
            acceptsProject("p-partial", { name: "noowner" }),
          ],
          heartbeats,
        );
        yield* reporter.start();
        yield* TestClock.adjust("90 seconds");
        expect(yield* Ref.get(heartbeats)).toEqual([]);

        yield* sql`
          INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
          VALUES ('fleet', 1, 'coordinator')
        `.pipe(Effect.orDie);
        yield* TestClock.adjust("30 seconds");
        const sent = yield* Ref.get(heartbeats);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.leases).toEqual([]);
        expect(sent[0]?.term).toBe(1);
        expect(sent[0]?.accepts?.repos).toEqual(["example/one", "other/two"]);
      }),
    ),
);

it.effect("an assignment in the heartbeat receipt is recorded as a subtask pickup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const assignment: FleetTaskAssignment = {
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
        },
      };
      const assignments = yield* Ref.make<ReadonlyArray<FleetTaskAssignment>>([assignment]);
      const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
      const { reporter, sql } = yield* acceptsReporterEnvironment(
        "accepts-pickup",
        [acceptsProject("p-one", { owner: "example", name: "one" })],
        heartbeats,
        assignments,
      );
      yield* sql`
        INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
        VALUES ('fleet', 1, 'coordinator')
      `.pipe(Effect.orDie);
      yield* reporter.start();
      yield* TestClock.adjust("30 seconds");

      const first = yield* FleetTaskPickups.list(sql);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        coordinator: "coordinator",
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
        },
      });

      // A repeated receipt records the same row again without duplicating it, and
      // a receipt without the assignment leaves the recorded pickup alone.
      yield* TestClock.adjust("30 seconds");
      expect(yield* FleetTaskPickups.list(sql)).toHaveLength(1);
      yield* Ref.set(assignments, []);
      yield* TestClock.adjust("30 seconds");
      const finalRows = yield* FleetTaskPickups.list(sql);
      expect(finalRows).toHaveLength(1);
      expect(finalRows[0]?.taskId).toBe("subtask-a");
    }),
  ),
);

it.effect(
  "a project added while the machine is idle: the assignment it earns is received within 35 seconds",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const assignment: FleetTaskAssignment = {
          repo: "example/one",
          issue: 7,
          taskId: "subtask-late",
          parentTaskId: "root",
          attempt: 1,
          fencing: "1",
          leaseUntil: "2999-01-01T00:00:00.000Z",
          spec: { title: "Late", message: "Work for a repository added late" },
        };
        const assignments = yield* Ref.make<ReadonlyArray<FleetTaskAssignment>>([]);
        const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
        const projects: Array<Project> = [];
        const { reporter, sql, publishProjectEvent } = yield* acceptsReporterEnvironment(
          "accepts-late-project",
          projects,
          heartbeats,
          assignments,
        );
        yield* sql`
          INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
          VALUES ('fleet', 1, 'coordinator')
        `.pipe(Effect.orDie);
        yield* reporter.start();
        yield* TestClock.adjust("1 second");
        projects.push(acceptsProject("p-late", { owner: "example", name: "one" }));
        // The commit publishes the project event the reporter watches; the
        // coordinator hands work out on its own 5 second tick, to a machine
        // whose newest heartbeat declares the repository.
        yield* publishProjectEvent("project.created");
        for (let second = 1; second <= 35; second++) {
          yield* TestClock.adjust("1 second");
          if (second % 5 !== 0) continue;
          const declared = (yield* Ref.get(heartbeats)).some((beat) =>
            beat.accepts?.repos.includes("example/one"),
          );
          if (declared) yield* Ref.set(assignments, [assignment]);
        }
        expect(yield* FleetTaskPickups.list(sql)).toHaveLength(1);
      }),
    ),
);

it.effect(
  "a project change that does not move the declared repositories sends no extra heartbeat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
        const projects = [acceptsProject("p-rename", { owner: "example", name: "one" })];
        const { reporter, sql, publishProjectEvent } = yield* acceptsReporterEnvironment(
          "accepts-rename",
          projects,
          heartbeats,
        );
        yield* sql`
          INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
          VALUES ('fleet', 1, 'coordinator')
        `.pipe(Effect.orDie);
        yield* reporter.start();
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(heartbeats)).toHaveLength(1);

        // A rename bumps updatedAt, so the watch re-reads the project, but the
        // repository is unchanged and no heartbeat leaves before the round.
        projects[0] = {
          ...projects[0]!,
          title: "renamed",
          updatedAt: "2026-11-17T00:00:00.000Z" as Project["updatedAt"],
        };
        yield* publishProjectEvent("project.meta-updated");
        yield* TestClock.adjust("25 seconds");
        expect(yield* Ref.get(heartbeats)).toHaveLength(1);

        // The periodic round still runs on its own schedule.
        yield* TestClock.adjust("6 seconds");
        expect((yield* Ref.get(heartbeats)).length).toBeGreaterThan(1);
      }),
    ),
);

it.effect("a repository identity resolving to a different remote is declared right away", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
      const projects = [acceptsProject("p-moved", { owner: "example", name: "one" })];
      const { reporter, sql, publishEnrichmentChange } = yield* acceptsReporterEnvironment(
        "accepts-enrichment",
        projects,
        heartbeats,
      );
      yield* sql`
          INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
          VALUES ('fleet', 1, 'coordinator')
        `.pipe(Effect.orDie);
      yield* reporter.start();
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(heartbeats)).toHaveLength(1);
      expect((yield* Ref.get(heartbeats))[0]?.accepts?.repos).toEqual(["example/one"]);

      // The remote moved without a project event: updatedAt is unchanged, so
      // only the invalidation that rides the enrichment change can move the
      // declaration ahead of the cache expiry.
      projects[0] = {
        ...projects[0]!,
        repositoryIdentity: {
          canonicalKey: "github.com/moved/one",
          owner: "moved",
          name: "one",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://github.com/moved/one.git",
          },
        },
      };
      yield* publishEnrichmentChange("/ws/p-moved", "moved", "one");
      yield* TestClock.adjust("5 seconds");
      const sent = yield* Ref.get(heartbeats);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent[1]?.accepts?.repos).toEqual(["moved/one"]);
    }),
  ),
);

it.effect(
  "heartbeats read a project's repository once per updatedAt, and declare projects past the first page",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
        const gitReads = yield* Ref.make(0);
        const projects = [
          ...Array.from({ length: 50 }, (_, index) =>
            acceptsProject(`p${index}`, { owner: "example", name: `repo${index}` }),
          ),
          acceptsProject("p-second-page", { owner: "late", name: "page" }),
        ];
        const { reporter, sql } = yield* acceptsReporterEnvironment(
          "accepts-cache",
          projects,
          heartbeats,
          undefined,
          gitReads,
        );
        yield* sql`
          INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
          VALUES ('fleet', 1, 'coordinator')
        `.pipe(Effect.orDie);
        yield* reporter.start();
        yield* TestClock.adjust("30 seconds");
        const latest = Effect.map(Ref.get(heartbeats), (sent) => sent.at(-1)?.accepts?.repos);
        const first = yield* latest;
        expect(first).toContain("late/page");
        expect(first).toHaveLength(51);
        const roundsSoFar = (yield* Ref.get(heartbeats)).length;
        expect(roundsSoFar).toBeGreaterThan(1);
        expect(yield* Ref.get(gitReads)).toBe(51);

        // Nothing changed: the next round declares the same repositories without git.
        yield* TestClock.adjust("30 seconds");
        expect((yield* Ref.get(heartbeats)).length).toBeGreaterThan(roundsSoFar);
        expect(yield* latest).toEqual(first);
        expect(yield* Ref.get(gitReads)).toBe(51);

        // A project that changed is read again, and only that one.
        projects[0] = {
          ...acceptsProject("p0", { owner: "moved", name: "repo0" }),
          updatedAt: "2026-11-17T00:00:00.000Z" as Project["updatedAt"],
        };
        yield* TestClock.adjust("30 seconds");
        const third = yield* latest;
        expect(third).toContain("moved/repo0");
        expect(third).not.toContain("example/repo0");
        expect(yield* Ref.get(gitReads)).toBe(52);

        // An unchanged project is still re-read now and then: a remote can change without an update.
        yield* TestClock.adjust("11 minutes");
        expect(yield* Ref.get(gitReads)).toBe(103);
      }),
    ),
);

/**
 * A finishing fixture with every peer call recorded. The thread shell starts
 * `completed` so registration goes straight into the completion transition.
 */
const finishingFixture = (
  filename: string,
  threadId: ThreadId,
  status: OrchestrationV2ThreadShell["status"] = "completed",
) =>
  Effect.gen(function* () {
    const shells = yield* Ref.make(
      new Map<ThreadId, OrchestrationV2ThreadShell>([[threadId, shell(threadId, status)]]),
    );
    const calls = yield* Ref.make<Array<{ tool: string; arguments: Record<string, unknown> }>>([]);
    const statusOutcome = yield* Ref.make<"recorded" | "stale">("recorded");
    const failRelease = yield* Ref.make(false);
    const firstSummaryUpsert = yield* Deferred.make<void>();
    const finalUpsert = yield* Deferred.make<void>();
    const statusSent = yield* Deferred.make<void>();
    const releaseAttempted = yield* Deferred.make<void>();
    const deps = Layer.mergeAll(
      localReporterDependencies,
      Scheduler.layer,
      Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (id: ThreadId) => Effect.map(Ref.get(shells), (map) => map.get(id) ?? null),
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(PeerMcpClient.PeerMcpClient)({
        call: (request) =>
          Effect.gen(function* () {
            yield* Ref.update(calls, (items) => [
              ...items,
              { tool: request.tool, arguments: request.arguments },
            ]);
            if (request.tool === "fleet_heartbeat")
              return yield* decodeHeartbeatResult(request.success, request.arguments.sequence).pipe(
                Effect.orDie,
              );
            if (request.tool === "fleet_report_status") {
              yield* Deferred.succeed(statusSent, undefined);
              return yield* decodeLeaseResult(request.success, yield* Ref.get(statusOutcome)).pipe(
                Effect.orDie,
              );
            }
            if (request.tool === "fleet_release") {
              yield* Deferred.succeed(releaseAttempted, undefined);
              if (yield* Ref.get(failRelease))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "offline",
                });
              return yield* decodeLeaseResult(request.success, "released").pipe(Effect.orDie);
            }
            if (request.tool === "fleet_summary_report") {
              const sessionRun = request.arguments.sessionRun;
              if (sessionRun === "running") {
                yield* Deferred.succeed(firstSummaryUpsert, undefined);
              } else if (typeof sessionRun === "string") {
                yield* Deferred.succeed(finalUpsert, undefined);
              }
            }
            return yield* decodePeerResult(request.success, { revision: 1, changed: true }).pipe(
              Effect.orDie,
            );
          }),
      }),
    );
    const build = () =>
      FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(deps),
        Layer.fresh,
        Layer.build,
      );
    return {
      build,
      calls,
      shells,
      statusOutcome,
      failRelease,
      firstSummaryUpsert,
      finalUpsert,
      statusSent,
      releaseAttempted,
    };
  });

const finishedSubtaskCalls = (
  calls: ReadonlyArray<{ tool: string; arguments: Record<string, unknown> }>,
) =>
  calls
    .filter((call) => call.tool !== "fleet_heartbeat")
    .map((call) =>
      call.tool === "fleet_summary_report"
        ? `fleet_summary_report:${String(call.arguments.sessionRun)}`
        : call.tool,
    );

it.effect.each([
  { sessionRun: "completed", status: "completed" },
  { sessionRun: "failed", status: "failed" },
  { sessionRun: "interrupted", status: "interrupted" },
] as const)(
  "a finishing subtask reports $status before it releases the lease",
  ({ sessionRun, status }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make(`subtask-finishes-${sessionRun}`);
        const fixture = yield* finishingFixture(
          "file:subtask-finish?mode=memory&cache=shared",
          threadId,
          sessionRun,
        );
        const context = yield* fixture.build();
        const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
        yield* reporter.trackTask(
          threadId,
          {
            fleetId: "coordinator",
            repo: "example/one",
            issue: 7,
            taskId: "subtask",
            attempt: 2,
            fencing: "fence-2",
          },
          { subtask: true },
        );
        yield* Deferred.await(fixture.finalUpsert);
        expect(finishedSubtaskCalls(yield* Ref.get(fixture.calls))).toEqual([
          "fleet_report_status",
          "fleet_release",
          `fleet_summary_report:${sessionRun}`,
        ]);
        const statusCall = (yield* Ref.get(fixture.calls)).find(
          (call) => call.tool === "fleet_report_status",
        );
        expect(statusCall?.arguments).toMatchObject({
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 2,
          fencing: "fence-2",
          status,
        });
      }),
    ),
);

it.effect("a freshly opened subtask thread whose shell is idle is not reported as finished", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("subtask-fresh-idle");
      const fixture = yield* finishingFixture(
        "file:subtask-fresh-idle?mode=memory&cache=shared",
        threadId,
        "idle",
      );
      const context = yield* fixture.build();
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* TestClock.adjust("15 seconds");
      // The executor registers the lease before it creates the thread, and a new thread
      // reads `idle` until its first turn starts. Nothing has run, so nothing may be
      // reported as completed and the lease must stay.
      const tools = (yield* Ref.get(fixture.calls)).map((call) => call.tool);
      expect(tools).not.toContain("fleet_report_status");
      expect(tools).not.toContain("fleet_release");
    }),
  ),
);

const summarySessionRuns = (
  calls: ReadonlyArray<{ tool: string; arguments: Record<string, unknown> }>,
) =>
  calls
    .filter((call) => call.tool === "fleet_summary_report")
    .map((call) => String(call.arguments.sessionRun));

it.effect("a fresh subtask thread is shown on the board as working, never as finished", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("subtask-fresh-board");
      const fixture = yield* finishingFixture(
        "file:subtask-fresh-board?mode=memory&cache=shared",
        threadId,
        "idle",
      );
      const context = yield* fixture.build();
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* TestClock.adjust("15 seconds");
      // `idle` maps to the finished phase on the coordinator, so a never-run
      // subtask must not report it before its first turn.
      const runs = summarySessionRuns(yield* Ref.get(fixture.calls));
      expect(runs.length).toBeGreaterThan(0);
      expect(runs).not.toContain("idle");
      expect(runs.map((run) => phaseFromSessionRun(run as never))).not.toContain("done");
    }),
  ),
);

it.effect("a subtask thread idle after a completed turn is still reported as finished", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("subtask-idle-after-turn");
      const fixture = yield* finishingFixture(
        "file:subtask-idle-after-turn?mode=memory&cache=shared",
        threadId,
        "idle",
      );
      // A shell with a run on record: the turn machinery engaged and ended,
      // so the same `idle` status is the end of work, not a thread yet to start.
      yield* Ref.update(fixture.shells, (map) =>
        new Map(map).set(
          threadId,
          shell(threadId, "idle", {
            latestRunId: RunId.make("run-1"),
            turnCount: 1,
          }),
        ),
      );
      const context = yield* fixture.build();
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* Deferred.await(fixture.finalUpsert);
      expect(finishedSubtaskCalls(yield* Ref.get(fixture.calls))).toEqual([
        "fleet_report_status",
        "fleet_release",
        "fleet_summary_report:idle",
      ]);
      const statusCall = (yield* Ref.get(fixture.calls)).find(
        (call) => call.tool === "fleet_report_status",
      );
      expect(statusCall?.arguments).toMatchObject({ status: "completed" });
    }),
  ),
);

it.effect("a stale terminal report marks the subtask lost and never releases it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-stale-finish-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("subtask-stale");
      const fixture = yield* finishingFixture(filename, threadId);
      yield* Ref.set(fixture.statusOutcome, "stale");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(
            yield* fixture.build(),
            FleetSummaryReporter.FleetSummaryReporter,
          );
          yield* reporter.trackTask(
            threadId,
            {
              fleetId: "coordinator",
              repo: "example/one",
              issue: 7,
              taskId: "subtask",
              attempt: 2,
              fencing: "fence-2",
            },
            { subtask: true },
          );
          yield* Deferred.await(fixture.statusSent);
          // Lane-serialized: the report continuation has finished once this event returns.
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          const sent = yield* Ref.get(fixture.calls);
          expect(sent.some((call) => call.tool === "fleet_report_status")).toBe(true);
          expect(sent.some((call) => call.tool === "fleet_release")).toBe(false);
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          expect(yield* Ref.get(fixture.calls)).toEqual(sent);
        }),
      );
      // The refusal survives a restart: no re-report, no release ever.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(
            yield* fixture.build(),
            FleetSummaryReporter.FleetSummaryReporter,
          );
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          const calls = yield* Ref.get(fixture.calls);
          expect(calls.filter((call) => call.tool === "fleet_report_status")).toHaveLength(1);
          expect(calls.some((call) => call.tool === "fleet_release")).toBe(false);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a subtask reported before a crash releases after restart without reporting again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-reported-restart-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("subtask-crash");
      const fixture = yield* finishingFixture(filename, threadId);
      yield* Ref.set(fixture.failRelease, true);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(
            yield* fixture.build(),
            FleetSummaryReporter.FleetSummaryReporter,
          );
          yield* reporter.trackTask(
            threadId,
            {
              fleetId: "coordinator",
              repo: "example/one",
              issue: 7,
              taskId: "subtask",
              attempt: 2,
              fencing: "fence-2",
            },
            { subtask: true },
          );
          yield* Deferred.await(fixture.releaseAttempted);
          // The release failed, but the recorded status must already be durable.
          const observer = new NodeSqlite.DatabaseSync(filename);
          const rows = observer
            .prepare("SELECT status_reported FROM fleet_summary_registrations WHERE thread_id = ?")
            .all(threadId) as unknown as ReadonlyArray<{ status_reported: number }>;
          observer.close();
          expect(rows).toEqual([{ status_reported: 1 }]);
        }),
      );
      yield* Ref.set(fixture.failRelease, false);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reporter = Context.get(
            yield* fixture.build(),
            FleetSummaryReporter.FleetSummaryReporter,
          );
          const before = yield* Ref.get(fixture.calls);
          yield* reporter.handle(fakeEvent(threadId, "run.updated"));
          yield* Deferred.await(fixture.finalUpsert);
          const after = (yield* Ref.get(fixture.calls)).slice(before.length);
          expect(after.some((call) => call.tool === "fleet_report_status")).toBe(false);
          expect(after.some((call) => call.tool === "fleet_release")).toBe(true);
          expect(finishedSubtaskCalls(after)).toEqual([
            "fleet_release",
            "fleet_summary_report:completed",
          ]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a finishing root task releases without reporting a terminal status", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("root-finishes");
      const fixture = yield* finishingFixture(
        "file:root-finish?mode=memory&cache=shared",
        threadId,
      );
      const context = yield* fixture.build();
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(threadId, {
        fleetId: "coordinator",
        repo: "example/one",
        issue: 7,
        taskId: "root",
        attempt: 1,
        fencing: "1",
      });
      yield* Deferred.await(fixture.finalUpsert);
      expect(finishedSubtaskCalls(yield* Ref.get(fixture.calls))).toEqual([
        "fleet_release",
        "fleet_summary_report:completed",
      ]);
    }),
  ),
);

it.effect("registrations written before the subtask column finish without a status report", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-legacy-row-" });
      const filename = path.join(directory, "ledger.sqlite");
      const threadId = ThreadId.make("legacy-root");
      const observer = new NodeSqlite.DatabaseSync(filename);
      observer.exec(`
        CREATE TABLE fleet_summary_registrations (
          thread_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          coordinator TEXT NOT NULL,
          repo TEXT,
          issue INTEGER,
          task_id TEXT,
          sent TEXT,
          deleting INTEGER NOT NULL DEFAULT 0,
          attempt INTEGER,
          fencing TEXT,
          PRIMARY KEY (thread_id, coordinator)
        )
      `);
      observer
        .prepare(
          `INSERT INTO fleet_summary_registrations
            (thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing)
           VALUES (?, 'task', 'coordinator', 'example/one', 7, 'root', NULL, 0, 1, '1')`,
        )
        .run(threadId);
      observer.close();
      const fixture = yield* finishingFixture(filename, threadId);
      const context = yield* fixture.build();
      const columnsObserver = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      const columns = columnsObserver
        .prepare("PRAGMA table_info(fleet_summary_registrations)")
        .all() as unknown as ReadonlyArray<{ name: string }>;
      columnsObserver.close();
      expect(columns.some((column) => column.name === "subtask")).toBe(true);
      expect(columns.some((column) => column.name === "status_reported")).toBe(true);
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* Deferred.await(fixture.finalUpsert);
      const calls = yield* Ref.get(fixture.calls);
      expect(calls.some((call) => call.tool === "fleet_report_status")).toBe(false);
      expect(finishedSubtaskCalls(calls)).toEqual([
        "fleet_release",
        "fleet_summary_report:completed",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("reportStatus sends the status of the tracked task entry over the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("status-probe");
      const fixture = yield* finishingFixture(
        "file:status-probe?mode=memory&cache=shared",
        threadId,
      );
      const context = yield* fixture.build();
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 2,
          fencing: "fence-2",
        },
        { subtask: true },
      );
      yield* Deferred.await(fixture.finalUpsert);
      const outcome = yield* reporter.reportStatus(
        threadId,
        EnvironmentId.make("coordinator"),
        "failed",
        "diverged",
      );
      expect(outcome).toBe("recorded");
      expect((yield* Ref.get(fixture.calls)).at(-1)?.arguments).toMatchObject({
        status: "failed",
        attempt: 2,
        fencing: "fence-2",
        pickupFailure: "diverged",
      });
      expect(
        yield* reporter.reportStatus(
          ThreadId.make("never-tracked"),
          EnvironmentId.make("coordinator"),
          "failed",
        ),
      ).toBe("untracked");
    }),
  ),
);

/** A subtask the coordinator assigned to `holder` and that holder has not reported on yet. */
const seedUnreportedAssignment = (sql: SqlClient.SqlClient, holder: string) =>
  Effect.gen(function* () {
    yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
    yield* sql`
      INSERT INTO node_claims (fleet_id, repo, issue, task_id, claimed_by, holder_environment,
        lease_until, executor, state, fencing, attempt, claim_idempotency_key, parent_task_id,
        task_status, picked_up)
      VALUES ('coordinator', 'example/one', 7, 'subtask', 'redispatch', ${holder},
        '2999-01-01T00:00:00.000Z', 'fleet', 'running', '2', 2, 'redispatch-key', 'root',
        'working', 0)`;
  });

const subtaskClaim = (coordinatorId: string) => ({
  fleetId: coordinatorId,
  repo: "example/one",
  issue: 7,
  taskId: "subtask",
  attempt: 2,
  fencing: "2",
});

const subtaskRowOf = (summary: FleetSummary.FleetSummary["Service"]) =>
  Effect.gen(function* () {
    const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
    const page = pages[0];
    if (page?.type !== "snapshot") throw new Error("Expected snapshot");
    return page.rows.find((row) => row.taskId === "subtask");
  });

it.effect.each(["diverged", "unreadable", undefined] as const)(
  "a pickup failure %s reported over a peer link reaches the coordinator row",
  (pickupFailure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const coordinatorContext = yield* FleetClaims.layerForTest().pipe(Layer.build);
        const coordinatorSummary = Context.get(coordinatorContext, FleetSummary.FleetSummary);
        const coordinatorSql = Context.get(coordinatorContext, SqlClient.SqlClient);
        yield* coordinatorSql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
        const peer = yield* servePeer(
          coordinator,
          McpHttpServer.layerFleetClaimsToolkit.pipe(
            Layer.provide(Layer.succeedContext(coordinatorContext)),
          ),
        );
        const peerA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
          Effect.flatMap((server) =>
            servePeer(
              nodeA,
              McpHttpServer.layerFleetClaimsToolkit.pipe(
                Layer.provide(Layer.succeedContext(coordinatorContext)),
              ),
            ).pipe(Effect.provideContext(server)),
          ),
        );
        const shells = yield* Ref.make(new Map<ThreadId, OrchestrationV2ThreadShell>());
        const node = yield* linkingEnvironment(nodeA, shells, peerA);
        yield* linkTo(node.links, peer);
        yield* linkTo(peer.links, peerA);

        // The coordinator knows the caller by the identity of the link, so the
        // node claims for itself and the row is then handed over as a redispatch.
        const claimed = yield* node.client.call({
          environmentId: coordinator.environmentId,
          tool: "fleet_claim",
          arguments: {
            repo: "example/one",
            issue: 7,
            taskId: "subtask",
            idempotencyKey: "peer-pickup-failure",
            parentTaskId: "root",
          },
          limits,
          success: FleetClaimClaimResult,
        });
        expect(claimed.outcome).toBe("claimed");
        yield* coordinatorSql`UPDATE node_claims SET claimed_by = 'redispatch'
          WHERE task_id = 'subtask'`;
        const threadId = ThreadId.make("peer-pickup-failure");
        yield* node.reporter.trackTaskDurable(
          threadId,
          { ...claimed.claim!, fleetId: coordinator.environmentId },
          { subtask: true },
        );
        const outcome = yield* node.reporter.reportStatus(
          threadId,
          EnvironmentId.make(coordinator.environmentId),
          "failed",
          pickupFailure,
        );
        expect(outcome).toBe("recorded");

        const row = yield* subtaskRowOf(coordinatorSummary);
        expect(row?.environmentId).toBe(claimed.claim!.holderEnvironment);
        expect(row?.taskStatus).toBe("failed");
        expect(row?.staleReason).toBe(pickupFailure);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["diverged", "unreadable", undefined] as const)(
  "a pickup failure %s reported by the coordinator machine itself reaches its own row",
  (pickupFailure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const selfId = EnvironmentId.make("self");
        const claimsContext = yield* FleetClaims.layerForTest(":memory:", selfId).pipe(Layer.build);
        const summary = Context.get(claimsContext, FleetSummary.FleetSummary);
        yield* seedUnreportedAssignment(Context.get(claimsContext, SqlClient.SqlClient), selfId);
        const reporterContext = yield* FleetSummaryReporter.layerForTest().pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(selfId),
              }),
              Layer.succeedContext(claimsContext),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                list: Effect.succeed([] as ReadonlyArray<PeerLinkSummary>),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({}),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(reporterContext, FleetSummaryReporter.FleetSummaryReporter);
        const threadId = ThreadId.make("local-pickup-failure");
        yield* reporter.trackTaskDurable(threadId, subtaskClaim(selfId), { subtask: true });
        const outcome = yield* reporter.reportStatus(threadId, selfId, "failed", pickupFailure);
        expect(outcome).toBe("recorded");

        const row = yield* subtaskRowOf(summary);
        expect(row?.environmentId).toBe(selfId);
        expect(row?.taskStatus).toBe("failed");
        expect(row?.staleReason).toBe(pickupFailure);
      }),
    ),
);

it.effect("reportStatus targets the requested coordinator for a reused thread ID", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("status-two-coordinators");
      const calls = yield* Ref.make<Array<{ environmentId: string; tool: string }>>([]);
      const sent = yield* Deferred.make<void>();
      const context = yield* FleetSummaryReporter.layerForTest().pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell(threadId, "running")),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  yield* Ref.update(calls, (items) => [
                    ...items,
                    { environmentId: request.environmentId, tool: request.tool },
                  ]);
                  if (request.tool === "fleet_report_status") {
                    return yield* decodeLeaseResult(request.success, "recorded").pipe(Effect.orDie);
                  }
                  if (request.environmentId === "second") yield* Deferred.succeed(sent, undefined);
                  return yield* decodePeerResult(request.success, {
                    revision: 1,
                    changed: true,
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const claim = { repo: "example/one", issue: 7, taskId: "task", attempt: 1, fencing: "1" };
      yield* reporter.trackTask(threadId, { ...claim, fleetId: "first" }, { subtask: true });
      yield* reporter.trackTask(threadId, { ...claim, fleetId: "second" }, { subtask: true });
      yield* Deferred.await(sent);
      expect(yield* reporter.reportStatus(threadId, EnvironmentId.make("second"), "failed")).toBe(
        "recorded",
      );
      expect((yield* Ref.get(calls)).filter((call) => call.tool === "fleet_report_status")).toEqual(
        [{ environmentId: "second", tool: "fleet_report_status" }],
      );
    }),
  ),
);

it.effect("heartbeatNow sends another round without waiting for the periodic interval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const heartbeats = yield* Ref.make<Array<FleetClaimHeartbeatInput>>([]);
      const { reporter, sql } = yield* acceptsReporterEnvironment("heartbeat-now", [], heartbeats);
      yield* sql`INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
        VALUES ('fleet', 1, 'coordinator')`.pipe(Effect.orDie);
      yield* reporter.start();
      yield* TestClock.adjust("1 second");
      const before = yield* Ref.get(heartbeats);
      expect(before).toHaveLength(1);
      yield* reporter.heartbeatNow();
      const after = yield* Ref.get(heartbeats);
      expect(after).toHaveLength(2);
      expect(after[1]?.sequence).toBe(before[0]!.sequence + 1);
    }),
  ),
);

it.effect("heartbeatNow waits on the same send lane as the round already in flight", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const heartbeats = yield* Ref.make<Array<number>>([]);
      const context = yield* FleetSummaryReporter.layerForTest(
        "file:lane?mode=memory&cache=shared",
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  const sent = yield* Ref.updateAndGet(heartbeats, (items) => [
                    ...items,
                    request.arguments.sequence as number,
                  ]);
                  if (sent.length === 1) {
                    yield* Deferred.succeed(firstEntered, undefined);
                    yield* Deferred.await(releaseFirst);
                  }
                  return yield* decodeHeartbeat({
                    sequence: request.arguments.sequence,
                    results: [],
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const sql = Context.get(
        yield* NodeSqliteClient.layer({ filename: "file:lane?mode=memory&cache=shared" }).pipe(
          Layer.build,
        ),
        SqlClient.SqlClient,
      );
      yield* sql`INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
        VALUES ('fleet', 1, 'coordinator')`.pipe(Effect.orDie);
      yield* reporter.start();
      yield* Deferred.await(firstEntered);
      const second = yield* Effect.forkChild(reporter.heartbeatNow());
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(heartbeats)).toEqual([1]);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(second);
      expect(yield* Ref.get(heartbeats)).toEqual([1, 2]);
    }),
  ),
);
/**
 * A reporter whose send lane is already held by a first heartbeat: track calls
 * queue behind it until `releaseFirst` completes.
 */
const laneBlockedReporter = Effect.fn("laneBlockedReporter")(function* (memoryName: string) {
  const filename = `file:${memoryName}?mode=memory&cache=shared`;
  const firstEntered = yield* Deferred.make<void>();
  const releaseFirst = yield* Deferred.make<void>();
  const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
    Layer.provide(
      Layer.mergeAll(
        localReporterDependencies,
        Scheduler.layer,
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
          listActiveShellIndex: () => Effect.succeed([]),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (request) =>
            Effect.gen(function* () {
              if (request.tool === "fleet_heartbeat") {
                if ((request.arguments.sequence as number) === 1) {
                  yield* Deferred.succeed(firstEntered, undefined);
                  yield* Deferred.await(releaseFirst);
                }
                return yield* decodeHeartbeat({
                  sequence: request.arguments.sequence,
                  results: [],
                }).pipe(Effect.orDie);
              }
              return yield* decodePeerResult(request.success, {
                revision: 1,
                changed: true,
              }).pipe(Effect.orDie);
            }),
        }),
      ),
    ),
    Layer.build,
  );
  const sqlContext = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
  const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
  const sql = Context.get(sqlContext, SqlClient.SqlClient);
  // Hold the send lane with the sequence-1 heartbeat before any track runs.
  yield* sql`INSERT INTO fleet_coordinator_terms (fleet_id, term, coordinator_id)
    VALUES ('fleet', 1, 'coordinator')`.pipe(Effect.orDie);
  yield* Effect.forkChild(reporter.heartbeatNow());
  yield* Deferred.await(firstEntered);
  return { reporter, sql, releaseFirst };
});

const durableClaim = (attempt: number) => ({
  fleetId: "coordinator" as never,
  repo: "example/one",
  issue: 7,
  taskId: "subtask-a",
  attempt,
  fencing: `fence-${attempt}`,
});

it.effect("trackTaskDurable does not return until the registration is durable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("durable-basic");
      const { reporter, sql, releaseFirst } = yield* laneBlockedReporter("durable-basic");
      const finished = yield* Ref.make(false);
      const fiber = yield* Effect.forkChild(
        reporter
          .trackTaskDurable(threadId, durableClaim(2), { subtask: true })
          .pipe(Effect.andThen(Ref.set(finished, true))),
      );
      // The registration fiber has run while the lane stays blocked across a
      // long window: no return, no row.
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(finished)).toBe(false);
      expect(
        yield* sql`SELECT thread_id FROM fleet_summary_registrations WHERE thread_id = ${threadId}`,
      ).toEqual([]);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Ref.get(finished)).toBe(true);
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly attempt: number;
        readonly subtask: number;
      }>`SELECT thread_id, attempt, subtask FROM fleet_summary_registrations WHERE thread_id = ${threadId}`;
      expect(rows).toEqual([{ thread_id: threadId, attempt: 2, subtask: 1 }]);
    }),
  ),
);

it.effect("superseded trackTaskDurable callers return together on the final landing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("durable-superseded");
      const { reporter, sql, releaseFirst } = yield* laneBlockedReporter("durable-superseded");
      const aSawAttempt = yield* Ref.make<number | null>(null);
      const bSawAttempt = yield* Ref.make<number | null>(null);
      const readAttempt =
        sql`SELECT attempt FROM fleet_summary_registrations WHERE thread_id = ${threadId}`.pipe(
          Effect.orDie,
          Effect.map(
            (rows) => (rows[0] as { readonly attempt: number } | undefined)?.attempt ?? null,
          ),
        );
      // Both tracks pend behind the blocked lane; the second supersedes the first.
      const fiberA = yield* Effect.forkChild(
        reporter
          .trackTaskDurable(threadId, durableClaim(1), { subtask: true })
          .pipe(
            Effect.andThen(Effect.flatMap(readAttempt, (attempt) => Ref.set(aSawAttempt, attempt))),
          ),
      );
      yield* TestClock.adjust("1 second");
      const fiberB = yield* Effect.forkChild(
        reporter
          .trackTaskDurable(threadId, durableClaim(2), { subtask: true })
          .pipe(
            Effect.andThen(Effect.flatMap(readAttempt, (attempt) => Ref.set(bSawAttempt, attempt))),
          ),
      );
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(aSawAttempt)).toBeNull();
      expect(yield* Ref.get(bSawAttempt)).toBeNull();

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(fiberA);
      yield* Fiber.join(fiberB);
      // Both waiters were released by the landing of the superseding attempt:
      // a caller that returned on its own superseded version would read attempt 1.
      expect(yield* Ref.get(aSawAttempt)).toBe(2);
      expect(yield* Ref.get(bSawAttempt)).toBe(2);
    }),
  ),
);

it.effect(
  "a registration superseded while its write is in flight releases its callers on the final landing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-inflight-" });
        const filename = path.join(directory, "durable-inflight.sqlite");
        const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
          Layer.provide(
            Layer.mergeAll(
              localReporterDependencies,
              Scheduler.layer,
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
                listActiveShellIndex: () => Effect.succeed([]),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (request) =>
                  request.tool === "fleet_heartbeat"
                    ? decodeHeartbeat({
                        sequence: request.arguments.sequence,
                        results: [],
                      }).pipe(Effect.orDie)
                    : decodePeerResult(request.success, { revision: 1, changed: true }).pipe(
                        Effect.orDie,
                      ),
              }),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
        const sql = Context.get(
          yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
          SqlClient.SqlClient,
        );
        const threadId = ThreadId.make("durable-inflight");
        const readAttempt =
          sql`SELECT attempt FROM fleet_summary_registrations WHERE thread_id = ${threadId}`.pipe(
            Effect.orDie,
            Effect.map(
              (rows) => (rows[0] as { readonly attempt: number } | undefined)?.attempt ?? null,
            ),
          );
        const aSaw = yield* Ref.make<number | null>(null);
        const bSaw = yield* Ref.make<number | null>(null);

        // An exclusive lock makes the first registration's write suspend in the
        // writer worker while the event loop keeps running.
        const lock = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const database = new NodeSqlite.DatabaseSync(filename);
            database.exec("BEGIN EXCLUSIVE");
            return database;
          }),
          (database) =>
            Effect.sync(() => {
              try {
                database.exec("ROLLBACK");
              } catch {
                // Already rolled back when the in-flight write was released.
              }
              database.close();
            }),
        );

        const fiberA = yield* Effect.forkChild(
          reporter
            .trackTaskDurable(threadId, durableClaim(1), { subtask: true })
            .pipe(Effect.andThen(Effect.flatMap(readAttempt, (attempt) => Ref.set(aSaw, attempt)))),
        );
        // The write is dispatched in this slice and then waits on the lock.
        yield* TestClock.adjust("1 second");
        const fiberB = yield* Effect.forkChild(
          reporter
            .trackTaskDurable(threadId, durableClaim(2), { subtask: true })
            .pipe(Effect.andThen(Effect.flatMap(readAttempt, (attempt) => Ref.set(bSaw, attempt)))),
        );
        // The overwrite lands while the first write is still locked in flight.
        yield* TestClock.adjust("1 second");
        yield* Effect.sync(() => {
          lock.exec("ROLLBACK");
        });
        yield* Fiber.join(fiberA);
        yield* Fiber.join(fiberB);
        // Both callers saw only the final landing: without the in-flight guard
        // the first caller returns with the superseded attempt 1.
        expect(yield* Ref.get(aSaw)).toBe(2);
        expect(yield* Ref.get(bSaw)).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("trackTask still returns before its registration lands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("fire-and-forget");
      const { reporter, sql, releaseFirst } = yield* laneBlockedReporter("fire-and-forget");
      const finished = yield* Ref.make(false);
      const fiber = yield* Effect.forkChild(
        reporter
          .trackTask(threadId, durableClaim(2), { subtask: true })
          .pipe(Effect.andThen(Ref.set(finished, true))),
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(finished)).toBe(true);
      expect(
        yield* sql`SELECT thread_id FROM fleet_summary_registrations WHERE thread_id = ${threadId}`,
      ).toEqual([]);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(fiber);
    }),
  ),
);

it.effect("untrack interrupts a durable caller whose registration never lands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("durable-untracked");
      const { reporter, releaseFirst } = yield* laneBlockedReporter("durable-untracked");
      const outcome = yield* Ref.make<"pending" | "interrupted" | "other">("pending");
      const fiber = yield* Effect.forkChild(
        reporter
          .trackTaskDurable(threadId, durableClaim(2), { subtask: true })
          .pipe(
            Effect.onExit((exit) =>
              Ref.set(
                outcome,
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? "interrupted"
                  : "other",
              ),
            ),
          ),
      );
      yield* TestClock.adjust("1 second");
      // Untracking forks because its lane phase would park behind the blocked
      // heartbeat; the pending-track deletion and the interruption happen before that.
      yield* Effect.forkChild(reporter.untrack(threadId));
      yield* Fiber.await(fiber);
      expect(yield* Ref.get(outcome)).toBe("interrupted");
      yield* Deferred.succeed(releaseFirst, undefined);
    }),
  ),
);

it.effect("a failed registration reaches every durable waiter as a defect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("durable-write-fails");
      const { reporter, sql, releaseFirst } = yield* laneBlockedReporter("durable-write-fails");
      yield* sql`CREATE TRIGGER fail_registration_insert BEFORE INSERT ON fleet_summary_registrations
        BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`.pipe(Effect.orDie);
      const outcomes = yield* Ref.make<Array<"defect" | "other">>([]);
      const record = Effect.onExit((exit: Exit.Exit<void>) => {
        const outcome: "defect" | "other" =
          Exit.isFailure(exit) && Cause.hasDies(exit.cause) && !Cause.hasInterruptsOnly(exit.cause)
            ? "defect"
            : "other";
        return Ref.update(outcomes, (items) => [...items, outcome]);
      });
      const fiberA = yield* Effect.forkChild(
        reporter.trackTaskDurable(threadId, durableClaim(1), { subtask: true }).pipe(record),
      );
      const fiberB = yield* Effect.forkChild(
        reporter.trackTaskDurable(threadId, durableClaim(2), { subtask: true }).pipe(record),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(releaseFirst, undefined);
      // Both waiters must come back: one hung caller means a stuck executor.
      yield* Fiber.await(fiberA);
      yield* Fiber.await(fiberB);
      expect(yield* Ref.get(outcomes)).toEqual(["defect", "defect"]);
      expect(
        yield* sql`SELECT thread_id FROM fleet_summary_registrations WHERE thread_id = ${threadId}`,
      ).toEqual([]);
    }),
  ),
);

it.effect.each(["offline", "timeout"] as const)(
  "subtask expires at the request-based deadline after %s, but root does not",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const filename = `file:deadline-${failure}?mode=memory&cache=shared`;
        const calls = yield* Ref.make(0);
        const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              localReporterDependencies,
              Scheduler.layer,
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (id) => Effect.succeed(shell(id, "running")),
                listActiveShellIndex: () => Effect.succeed([]),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (request) => {
                  if (request.tool !== "fleet_heartbeat")
                    return decodePeerResult(request.success, { revision: 1, changed: true }).pipe(
                      Effect.orDie,
                    );
                  return Effect.gen(function* () {
                    const count = yield* Ref.updateAndGet(calls, (n) => n + 1);
                    if (count > 1) {
                      if (failure === "timeout") return yield* Effect.never;
                      return yield* new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "offline",
                      });
                    }
                    const leases = request.arguments.leases as FleetClaimHeartbeatInput["leases"];
                    return yield* decodeHeartbeat({
                      sequence: request.arguments.sequence,
                      results: leases.map((lease) => ({
                        ...lease,
                        outcome: "renewed",
                        claim: null,
                      })),
                    }).pipe(Effect.orDie);
                  });
                },
              }),
            ),
          ),
          Layer.build,
        );
        const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
        const sql = Context.get(
          yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
          SqlClient.SqlClient,
        );
        for (const taskId of ["subtask", "root"]) {
          const id = ThreadId.make(taskId);
          yield* reporter.trackTask(
            id,
            { fleetId: "remote", repo: "example/one", issue: 7, taskId, attempt: 1, fencing: "1" },
            taskId === "subtask" ? { subtask: true } : undefined,
          );
          yield* reporter.handle(fakeEvent(id, "run.updated"));
        }
        yield* reporter.start();
        yield* TestClock.adjust("79 seconds");
        const states = () =>
          sql<{
            thread_id: string;
            deleting: number;
          }>`SELECT thread_id, deleting FROM fleet_summary_registrations ORDER BY thread_id`;
        expect(yield* states()).toEqual([
          { thread_id: "root", deleting: 0 },
          { thread_id: "subtask", deleting: 0 },
        ]);
        yield* TestClock.adjust("1 second");
        expect(yield* states()).toEqual([
          { thread_id: "root", deleting: 0 },
          { thread_id: "subtask", deleting: 2 },
        ]);
      }),
    ),
);

it.effect("a slow renewal counts its deadline from the request, not the answer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const filename = "file:deadline-slow?mode=memory&cache=shared";
      const calls = yield* Ref.make(0);
      const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(shell(id, "running")),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  if (request.tool !== "fleet_heartbeat")
                    return yield* decodePeerResult(request.success, {
                      revision: 1,
                      changed: true,
                    }).pipe(Effect.orDie);
                  const count = yield* Ref.updateAndGet(calls, (n) => n + 1);
                  if (count === 1) yield* Effect.sleep("19 seconds");
                  else return yield* Effect.never;
                  const leases = request.arguments.leases as FleetClaimHeartbeatInput["leases"];
                  return yield* decodeHeartbeat({
                    sequence: request.arguments.sequence,
                    results: leases.map((lease) => ({ ...lease, outcome: "renewed", claim: null })),
                  }).pipe(Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const sql = Context.get(
        yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
        SqlClient.SqlClient,
      );
      const threadId = ThreadId.make("slow-subtask");
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "remote",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.start();
      const deleting = () =>
        sql<{
          deleting: number;
        }>`SELECT deleting FROM fleet_summary_registrations WHERE thread_id = ${threadId}`;
      yield* TestClock.adjust("79 seconds");
      expect(yield* deleting()).toEqual([{ deleting: 0 }]);
      yield* TestClock.adjust("1 second");
      expect(yield* deleting()).toEqual([{ deleting: 2 }]);
    }),
  ),
);

it.effect("a subtask that never renews expires from the deadline armed before the request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const filename = "file:deadline-never?mode=memory&cache=shared";
      const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(shell(id, "running")),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                request.tool === "fleet_heartbeat"
                  ? Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "offline",
                      }),
                    )
                  : decodePeerResult(request.success, { revision: 1, changed: true }).pipe(
                      Effect.orDie,
                    ),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const sql = Context.get(
        yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
        SqlClient.SqlClient,
      );
      const threadId = ThreadId.make("never-renewed");
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "remote",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.start();
      const deleting = () =>
        sql<{
          deleting: number;
        }>`SELECT deleting FROM fleet_summary_registrations WHERE thread_id = ${threadId}`;
      yield* TestClock.adjust("79 seconds");
      expect(yield* deleting()).toEqual([{ deleting: 0 }]);
      yield* TestClock.adjust("1 second");
      expect(yield* deleting()).toEqual([{ deleting: 2 }]);
    }),
  ),
);

it.effect("a refusal restarts the deadline from the next request when the link then drops", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const filename = "file:deadline-refusal-then-drop?mode=memory&cache=shared";
      const calls = yield* Ref.make(0);
      const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(shell(id, "running")),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (request) =>
                Effect.gen(function* () {
                  if (request.tool !== "fleet_heartbeat")
                    return yield* decodePeerResult(request.success, {
                      revision: 1,
                      changed: true,
                    }).pipe(Effect.orDie);
                  const count = yield* Ref.updateAndGet(calls, (n) => n + 1);
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message:
                      count === 1
                        ? "fleet-claims:not-coordinator the coordinator changed"
                        : "offline",
                  });
                }),
            }),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const sql = Context.get(
        yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
        SqlClient.SqlClient,
      );
      const threadId = ThreadId.make("refusal-then-drop");
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "remote",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.start();
      const deleting = () =>
        sql<{
          deleting: number;
        }>`SELECT deleting FROM fleet_summary_registrations WHERE thread_id = ${threadId}`;
      yield* TestClock.adjust("109 seconds");
      expect(yield* deleting()).toEqual([{ deleting: 0 }]);
      yield* TestClock.adjust("1 second");
      expect(yield* deleting()).toEqual([{ deleting: 2 }]);
    }),
  ),
);

it.effect("a real peer not-coordinator refusal freezes the subtask deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const claimsContext = yield* claimsLayer.pipe(Layer.build);
      const terms = Context.get(claimsContext, CoordinatorTerm.CoordinatorTerm);
      yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "another-coordinator", 0, null);
      const peer = yield* servePeer(
        coordinator,
        McpHttpServer.layerFleetClaimsToolkit.pipe(
          Layer.provide(Layer.succeedContext(claimsContext)),
        ),
      );
      const peerA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
        Effect.flatMap((server) =>
          servePeer(
            nodeA,
            McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer)),
          ).pipe(Effect.provideContext(server)),
        ),
      );
      yield* linkTo(peerA.links, peer);
      yield* linkTo(peer.links, peerA);
      const refusal = yield* peerA.client
        .call({
          environmentId: coordinator.environmentId,
          tool: "fleet_heartbeat",
          arguments: { sequence: 1, leases: [] },
          limits,
          success: FleetClaimHeartbeatResult,
        })
        .pipe(Effect.flip);
      expect(refusal.message).toMatch(/^fleet-claims:not-coordinator\b/);
      const filename = "file:wire-refusal?mode=memory&cache=shared";
      const context = yield* FleetSummaryReporter.layerForTest(filename).pipe(
        Layer.provide(
          Layer.mergeAll(
            localReporterDependencies,
            Scheduler.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.succeed(PeerMcpClient.PeerMcpClient, peerA.client),
          ),
        ),
        Layer.build,
      );
      const reporter = Context.get(context, FleetSummaryReporter.FleetSummaryReporter);
      const sql = Context.get(
        yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build),
        SqlClient.SqlClient,
      );
      const threadId = ThreadId.make("wire-subtask");
      yield* reporter.trackTask(
        threadId,
        {
          fleetId: "coordinator",
          repo: "example/one",
          issue: 7,
          taskId: "subtask",
          attempt: 1,
          fencing: "1",
        },
        { subtask: true },
      );
      yield* reporter.handle(fakeEvent(threadId, "run.updated"));
      yield* reporter.heartbeatNow();
      yield* TestClock.adjust("40 seconds");
      yield* reporter.heartbeatNow();
      yield* TestClock.adjust("81 seconds");
      expect(
        yield* sql`SELECT deleting FROM fleet_summary_registrations WHERE thread_id = ${threadId}`,
      ).toEqual([{ deleting: 0 }]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const seedRegistration = (
  observer: NodeSqlite.DatabaseSync,
  row: {
    readonly threadId: string;
    readonly taskId: string;
    readonly deleting: number;
    readonly subtask: 0 | 1;
    readonly attempt?: number;
  },
) =>
  observer
    .prepare(
      `INSERT INTO fleet_summary_registrations
        (thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing, subtask, status_reported)
       VALUES (?, 'task', 'coordinator', 'example/one', 7, ?, NULL, ?, ?, 'fence', ?, 0)`,
    )
    .run(row.threadId, row.taskId, row.deleting, row.attempt ?? 2, row.subtask);

const readDeleting = (filename: string, threadId: string) => {
  const observer = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  const rows = observer
    .prepare("SELECT deleting FROM fleet_summary_registrations WHERE thread_id = ?")
    .all(threadId) as unknown as ReadonlyArray<{ deleting: number }>;
  observer.close();
  return rows.map((row) => row.deleting);
};

it.effect(
  "subtaskLeases lists live subtask registrations from the ledger, lost ones included",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-subtask-leases-" });
        const filename = path.join(directory, "ledger.sqlite");
        const fixture = yield* finishingFixture(filename, ThreadId.make("unused"));
        // The first build creates the table; the rows land before the restart.
        yield* Effect.scoped(fixture.build());
        const observer = new NodeSqlite.DatabaseSync(filename);
        seedRegistration(observer, { threadId: "live", taskId: "t-live", deleting: 0, subtask: 1 });
        seedRegistration(observer, { threadId: "lost", taskId: "t-lost", deleting: 2, subtask: 1 });
        seedRegistration(observer, {
          threadId: "lost-finishing",
          taskId: "t-lost-finishing",
          deleting: 7,
          subtask: 1,
        });
        seedRegistration(observer, {
          threadId: "tombstoned",
          taskId: "t-gone",
          deleting: 1,
          subtask: 1,
        });
        seedRegistration(observer, { threadId: "root", taskId: "t-root", deleting: 2, subtask: 0 });
        observer.close();

        const reporter = Context.get(
          yield* fixture.build(),
          FleetSummaryReporter.FleetSummaryReporter,
        );
        const leases = yield* reporter.subtaskLeases();
        expect(leases.toSorted((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
          {
            threadId: "live",
            coordinator: "coordinator",
            repo: "example/one",
            issue: 7,
            taskId: "t-live",
            attempt: 2,
            lost: false,
          },
          {
            threadId: "lost",
            coordinator: "coordinator",
            repo: "example/one",
            issue: 7,
            taskId: "t-lost",
            attempt: 2,
            lost: true,
          },
          {
            threadId: "lost-finishing",
            coordinator: "coordinator",
            repo: "example/one",
            issue: 7,
            taskId: "t-lost-finishing",
            attempt: 2,
            lost: true,
          },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "a lost subtask whose session ends reports nothing and stays refused; a root does not",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-lost-finish-" });
        const filename = path.join(directory, "ledger.sqlite");
        const subtaskThread = ThreadId.make("lost-subtask");
        const rootThread = ThreadId.make("lost-root");
        const fixture = yield* finishingFixture(filename, subtaskThread);
        yield* Effect.scoped(fixture.build());
        const observer = new NodeSqlite.DatabaseSync(filename);
        seedRegistration(observer, {
          threadId: subtaskThread,
          taskId: "subtask",
          deleting: 2,
          subtask: 1,
        });
        seedRegistration(observer, {
          threadId: rootThread,
          taskId: "root",
          deleting: 2,
          subtask: 0,
          attempt: 1,
        });
        observer.close();
        yield* Ref.update(fixture.shells, (map) =>
          new Map(map).set(rootThread, shell(rootThread, "completed")),
        );
        // Releasing the root fails, so its transitional row stays readable.
        yield* Ref.set(fixture.failRelease, true);

        const reporter = Context.get(
          yield* fixture.build(),
          FleetSummaryReporter.FleetSummaryReporter,
        );
        yield* reporter.handle(fakeEvent(subtaskThread, "run.updated"));
        expect(finishedSubtaskCalls(yield* Ref.get(fixture.calls))).toEqual([]);
        expect(readDeleting(filename, subtaskThread)).toEqual([7]);

        yield* reporter.handle(fakeEvent(rootThread, "run.updated"));
        expect(finishedSubtaskCalls(yield* Ref.get(fixture.calls))).toEqual(["fleet_release"]);
        expect(readDeleting(filename, rootThread)).toEqual([4]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
