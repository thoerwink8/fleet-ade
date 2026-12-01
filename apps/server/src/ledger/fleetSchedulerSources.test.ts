import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { EnvironmentId, type FleetSummaryError, type FleetSummaryEvent } from "@t3tools/contracts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";
import { layerFleetScheduler } from "./fleetSchedulerSources.ts";

const caller = (environmentId: string) => ({ sessionId: environmentId, environmentId });

const claimInput = (taskId: string, idempotencyKey: string, parentTaskId?: string) => ({
  repo: "example/one",
  issue: 7,
  taskId,
  idempotencyKey,
  ...(parentTaskId === undefined ? {} : { parentTaskId }),
});

const openClient = (filename: string) =>
  Effect.map(Layer.build(NodeSqliteClient.layer({ filename })), (context) =>
    Context.get(context, SqlClient.SqlClient),
  );

// The ambient SqlClient plays the role layerPersistence plays in production;
// seeds and assertions use a direct ledger-file client where fleet tables live.
const buildWiring = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-wiring-" });
  yield* fs.makeDirectory(path.join(directory, "userdata"));
  const ledgerFile = path.join(directory, "userdata", "ledger.sqlite");
  const mainFile = path.join(directory, "main.sqlite");

  const registrations = new Map<string, Effect.Effect<void, never, never>>();
  const registerImpl = <E, R>(name: string, runDueWork: Effect.Effect<void, E, R>) =>
    Effect.map(Effect.context<R>(), (context) => {
      const closed: Effect.Effect<void, never, never> = Effect.provideContext(
        Effect.orDie(runDueWork),
        context,
      );
      registrations.set(name, closed);
    });
  const schedulerStub = Layer.succeed(Scheduler.Scheduler, { register: registerImpl });

  const derivedPaths = yield* ServerConfig.deriveServerPaths(directory, undefined);
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    ...derivedPaths,
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    cwd: process.cwd(),
    baseDir: directory,
    mode: "web",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    port: 0,
    host: undefined,
    desktopBootstrapToken: undefined,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: false,
    startupPresentation: "browser",
  } as never);

  // server.ts lists the claims and summary layers next to the scheduler sources:
  // the instances the test reads must be the ones the sources are wired to.
  const layer = Layer.mergeAll(layerFleetScheduler, FleetClaims.layer, FleetSummary.layer).pipe(
    Layer.provideMerge(schedulerStub),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: mainFile })),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("coordinator")),
      }),
    ),
    Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true })),
  );
  // keepEnvironments reads peer links from the main database at construction
  // time; the table must exist before the layer builds. An empty table is the
  // truthful shape before any environment is linked.
  const mainSql = yield* openClient(mainFile);
  yield* mainSql`CREATE TABLE IF NOT EXISTS peer_environment_links (
    environment_id TEXT PRIMARY KEY
  )`;

  const context = yield* Layer.build(layer);

  const ledgerSql = yield* openClient(ledgerFile);
  yield* ledgerSql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;

  // The tick only decides while this machine holds the term; the wiring cases
  // exercise deciding rounds, so the harness starts from term 1 like production.
  yield* Context.get(context, CoordinatorTerm.CoordinatorTerm).observe(
    CoordinatorTerm.FLEET_TERM_KEY,
    1,
    "coordinator",
  );

  return {
    claims: Context.get(context, FleetClaims.FleetClaims),
    redispatch: Context.get(context, FleetRedispatch.FleetRedispatch),
    terms: Context.get(context, CoordinatorTerm.CoordinatorTerm),
    summary: Context.get(context, FleetSummary.FleetSummary),
    registrations,
    sql: ledgerSql,
    ledgerFile,
    mainFile,
  } as const;
});

const withWiring = <A, E, R>(
  body: (harness: Effect.Success<typeof buildWiring>) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* buildWiring;
      return yield* body(harness);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const seedAwaiting = (harness: Effect.Success<typeof buildWiring>) =>
  Effect.gen(function* () {
    const { claims, summary, sql } = harness;
    // coordinator holds root and three filler leases: at the production cap of
    // four it is full, and with no other machine online nothing can dispatch.
    yield* claims.claim(caller("coordinator"), claimInput("root", "claim-root"));
    for (const filler of ["fill-1", "fill-2", "fill-3"]) {
      yield* claims.claim(caller("coordinator"), claimInput(filler, `claim-${filler}`));
    }
    yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-child", "root"));
    yield* summary.report("machine-a", {
      type: "upsert-task",
      repo: "example/one",
      issue: 7,
      taskId: "child-a",
      threadId: "thread-child-a",
      title: "child a",
      sessionRun: "running",
      reason: "working",
      needsYou: false,
      lastProgress: "",
    });
    yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z'
      WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'`;
  });

const staleReasonOf = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly stale_reason: string | null }>`
      SELECT stale_reason FROM fleet_summary_rows
      WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
    `,
    (rows) => rows[0]?.stale_reason ?? null,
  );

it.effect("接线：重派写进的等机器标记，扫陈旧的同一个 FleetSummary 实例读得到", () =>
  withWiring((harness) =>
    Effect.gen(function* () {
      yield* seedAwaiting(harness);
      const round = yield* harness.redispatch.tick;
      assert.deepEqual(
        round.awaitingMachine.map((entry) => entry.taskId),
        ["child-a"],
      );

      const sweep = harness.registrations.get("fleet-summary-stale");
      assert.notStrictEqual(sweep, undefined);
      if (sweep === undefined) return;
      yield* sweep;
      // The sweep reads "awaiting machine" only if it shares the instance the
      // redispatch wrote its awaiting set into.
      assert.strictEqual(yield* staleReasonOf(harness.sql), "awaiting machine");
    }),
  ),
);

it.effect("接线：丢了协调者任期的 tick 清空等机器集合，看板不再挂等机器", () =>
  withWiring((harness) =>
    Effect.gen(function* () {
      yield* seedAwaiting(harness);
      yield* harness.redispatch.tick;
      const sweep = harness.registrations.get("fleet-summary-stale");
      assert.notStrictEqual(sweep, undefined);
      if (sweep === undefined) return;
      yield* sweep;
      assert.strictEqual(yield* staleReasonOf(harness.sql), "awaiting machine");

      // The term moves to another machine: this tick must drop the set even
      // though it decides nothing, or this machine's sweep keeps the stale mark.
      yield* harness.terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      const foreign = yield* harness.redispatch.tick;
      assert.strictEqual(foreign.coordinator, false);
      assert.deepEqual(foreign.assigned, []);
      yield* sweep;
      assert.notStrictEqual(yield* staleReasonOf(harness.sql), "awaiting machine");
    }),
  ),
);

it.effect("接线：状态上报和扫陈旧发布的行，订阅的是同一个 FleetSummary 实例", () =>
  withWiring((harness) =>
    Effect.gen(function* () {
      const { claims, redispatch, summary, sql } = harness;
      yield* claims.claim(caller("machine-a"), claimInput("root", "claim-root"));
      yield* claims.claim(caller("machine-a"), claimInput("child-a", "claim-child", "root"));
      yield* claims.heartbeat("machine-b", {
        sequence: 1,
        leases: [],
        accepts: { repos: ["example/one"] },
      });
      yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z'
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'`;
      assert.strictEqual((yield* redispatch.tick).assigned.length, 1);
      const latest = (
        live: Stream.Stream<FleetSummaryEvent, FleetSummaryError>,
        sentinel: string,
      ) =>
        Effect.gen(function* () {
          yield* summary.report("coordinator", {
            type: "upsert-adhoc",
            threadId: sentinel,
            title: sentinel,
            sessionRun: "running",
            reason: "working",
            needsYou: false,
            lastProgress: "",
          });
          const events = yield* Stream.runCollect(live.pipe(Stream.take(1)));
          const first = events[0];
          return first?.type === "upsert" ? first.row.staleReason : first?.type;
        });
      const revisionNow = Effect.gen(function* () {
        const pages = yield* Stream.runCollect((yield* summary.subscribe({})).pipe(Stream.take(1)));
        const page = pages[0];
        if (page?.type !== "snapshot") throw new Error("Expected snapshot");
        return page.revision;
      });

      // The scheduler runs the registered sweep once the assignment's lease is over.
      const sweepLive = yield* summary.subscribe({ cursor: yield* revisionNow });
      yield* TestClock.adjust("91 seconds");
      const sweep = harness.registrations.get("fleet-summary-stale");
      assert.notStrictEqual(sweep, undefined);
      if (sweep === undefined) return;
      yield* sweep;
      assert.strictEqual(yield* latest(sweepLive, "sentinel-sweep"), "missed pickup");

      // A holder's own failure report travels through the claims service.
      const reportLive = yield* summary.subscribe({ cursor: yield* revisionNow });
      const failed = yield* claims.reportStatus(caller("machine-b"), {
        repo: "example/one",
        issue: 7,
        taskId: "child-a",
        attempt: 2,
        fencing: "2",
        status: "failed",
        pickupFailure: "diverged",
      });
      assert.strictEqual(failed.outcome, "recorded");
      assert.strictEqual(yield* latest(reportLive, "sentinel-report"), "diverged");
    }),
  ),
);
it.effect("落库：机群表建在 ledger.sqlite，主状态库一张都没有", () =>
  withWiring((harness) =>
    Effect.gen(function* () {
      const ledgerTables = yield* harness.sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
          'node_claims', 'fleet_environment_heartbeats', 'fleet_summary_rows'
        )
      `;
      assert.strictEqual(ledgerTables.length, 3);

      // The ambient SqlClient plays the main database in this composition; the
      // fleet tables must not exist there. This is the regression the
      // layerShared wiring risked: fleet claims bound to statev2.sqlite.
      const mainTables = yield* Effect.scoped(
        Effect.flatMap(
          openClient(harness.mainFile),
          (main) =>
            main<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
              'node_claims', 'fleet_environment_heartbeats', 'fleet_summary_rows'
            )
          `,
        ),
      );
      assert.strictEqual(mainTables.length, 0);
    }),
  ),
);
