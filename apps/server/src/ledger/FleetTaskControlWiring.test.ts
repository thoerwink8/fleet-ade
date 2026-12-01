import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { EnvironmentId } from "@t3tools/contracts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTaskControl from "./FleetTaskControl.ts";
import { layerFleetScheduler } from "./fleetSchedulerSources.ts";

const caller = (environmentId: string) => ({ sessionId: environmentId, environmentId });

const openClient = (filename: string) =>
  Effect.map(Layer.build(NodeSqliteClient.layer({ filename })), (context) =>
    Context.get(context, SqlClient.SqlClient),
  );

// The ambient SqlClient plays the role layerPersistence plays in production;
// seeds and assertions use a direct ledger-file client where fleet tables live.
// Same composition as fleetSchedulerSources.test.ts, plus the FleetTaskControl
// layer server.ts provides to the RPC routes.
const buildWiring = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-control-wiring-" });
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

  const configLayer = ServerConfig.layerTest(process.cwd(), directory);

  // server.ts merges the fleet scheduler sources with the claims and summary
  // layers and provides FleetTaskControl to the routes: the instances the test
  // drives must be the ones the production graph shares.
  const layer = Layer.mergeAll(
    layerFleetScheduler,
    FleetClaims.layer,
    FleetSummary.layer,
    FleetTaskControl.layer,
  ).pipe(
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

  yield* Context.get(context, CoordinatorTerm.CoordinatorTerm).observe(
    CoordinatorTerm.FLEET_TERM_KEY,
    1,
    "coordinator",
  );

  return {
    claims: Context.get(context, FleetClaims.FleetClaims),
    control: Context.get(context, FleetTaskControl.FleetTaskControl),
    redispatch: Context.get(context, FleetRedispatch.FleetRedispatch),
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

const seedRedispatchable = (harness: Effect.Success<typeof buildWiring>) =>
  Effect.gen(function* () {
    const { claims, sql } = harness;
    // machine-a holds the root and the subtask; machine-b declares the repo so
    // the redispatch has a machine to land on. The subtask lease is expired:
    // exactly the state the board's redispatch button acts on.
    yield* claims.claim(caller("machine-a"), {
      repo: "example/one",
      issue: 7,
      taskId: "root",
      idempotencyKey: "claim-root",
    });
    yield* claims.claim(caller("machine-a"), {
      repo: "example/one",
      issue: 7,
      taskId: "child",
      idempotencyKey: "claim-child",
      parentTaskId: "root",
    });
    yield* claims.heartbeat("machine-b", {
      sequence: 1,
      leases: [],
      accepts: { repos: ["example/one"] },
    });
    yield* sql`UPDATE node_claims SET lease_until = '1970-01-01T00:00:00.000Z'
      WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child'`;
    const [row] = yield* sql<{ readonly attempt: number }>`
      SELECT attempt FROM node_claims WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child'
    `;
    return { attempt: Number(row!.attempt) };
  });

// The timeout is the assertion target, not the test timeout: the defect under
// test is these calls never returning, so a call that outlives the bound is
// the failure being measured. Everything here completes in milliseconds when
// nothing is wedged.
const watched = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () => Effect.die(new Error(`${label} hung`)),
    }),
  );

it.live("生产组装：重派与扫陈旧、心跳并发时都能返回，之后停止和心跳也能返回", () =>
  withWiring((harness) =>
    Effect.gen(function* () {
      const { control, claims, summary, registrations } = harness;
      const { attempt } = yield* seedRedispatchable(harness);
      const input = { repo: "example/one", issue: 7, taskId: "child", expectedAttempt: attempt };
      const sweep = registrations.get("fleet-summary-stale");
      assert.notStrictEqual(sweep, undefined);
      if (sweep === undefined) return;

      const acquired = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* summary
        .withPublishLock(
          Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(acquired);
      const pending = yield* Effect.all(
        [
          watched("redispatch", control.redispatch(input)),
          watched("sweepStale", sweep),
          watched(
            "heartbeat",
            claims.heartbeat("machine-b", {
              sequence: 2,
              leases: [],
              accepts: { repos: ["example/one"] },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const [redispatched, , heartbeated] = yield* Fiber.join(pending);
      assert.strictEqual(redispatched.outcome, "done");
      assert.strictEqual(heartbeated.sequence, 2);

      // The ledger must still answer after the concurrent round: a wedged
      // publish lock or connection shows up here first.
      const stopped = yield* watched(
        "stop-after-redispatch",
        control.stop({
          ...input,
          expectedAttempt: attempt + 1,
        }),
      );
      assert.strictEqual(stopped.outcome, "done");
      yield* watched(
        "heartbeat-after-redispatch",
        claims.heartbeat("machine-b", {
          sequence: 3,
          leases: [],
          accepts: { repos: ["example/one"] },
        }),
      );
      yield* watched("sweep-after-redispatch", sweep);
      yield* watched(
        "report-after-redispatch",
        summary.report("machine-b", {
          type: "upsert-adhoc",
          threadId: "afterwards",
          title: "afterwards",
          sessionRun: "running",
          reason: "working",
          needsYou: false,
          lastProgress: "",
        }),
      );
    }),
  ),
);
