import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as FleetSummary from "./FleetSummary.ts";
import { registerFleetSources } from "./fleetSchedulerSources.ts";

// The wiring proof: registrations captured from one registerFleetSources run,
// over one ledger file with the production composition's dependencies, share
// the FleetSummary instance — what redispatch writes into the awaiting set is
// what the stale sweep reads back out.
it.effect("接线：重派写进的等机器标记，扫陈旧的同一个 FleetSummary 实例读得到", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-wiring-" });
      const filename = path.join(directory, "ledger.sqlite");

      // Registration capture mirrors the real Scheduler, which closes the
      // source over the registration context the same way.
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

      const layer = Layer.effectDiscard(registerFleetSources).pipe(
        Layer.provideMerge(schedulerStub),
        Layer.provideMerge(
          FleetRedispatch.layerForTest(filename, "coordinator", 1, { enabled: true }),
        ),
      );
      const context = yield* Layer.build(layer);
      const claims = Context.get(context, FleetClaims.FleetClaims);
      const sql = Context.get(context, SqlClient.SqlClient);

      yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one')`;
      // The coordinator holds the parent root itself, so at cap 1 it is full;
      // machine-a only holds the child that expires.
      yield* claims.claim(
        { sessionId: "coordinator", environmentId: "coordinator" },
        {
          repo: "example/one",
          issue: 7,
          taskId: "root",
          idempotencyKey: "claim-root",
        },
      );
      yield* claims.claim(
        { sessionId: "machine-a", environmentId: "machine-a" },
        {
          repo: "example/one",
          issue: 7,
          taskId: "child-a",
          idempotencyKey: "claim-child",
          parentTaskId: "root",
        },
      );
      yield* claims.heartbeat("machine-b", { sequence: 1, leases: [] });
      const summary = Context.get(context, FleetSummary.FleetSummary);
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

      // coordinator holds root at cap 1 and machine-b holds its own lease, so
      // every candidate is full: the round must end awaiting.
      yield* claims.claim(
        { sessionId: "machine-b", environmentId: "machine-b" },
        { repo: "example/one", issue: 7, taskId: "busy", idempotencyKey: "claim-busy" },
      );
      yield* claims.heartbeat("machine-b", { sequence: 2, leases: [] });

      const redispatchEffect = registrations.get("fleet-redispatch");
      const sweepEffect = registrations.get("fleet-summary-stale");
      assert.notStrictEqual(redispatchEffect, undefined);
      assert.notStrictEqual(sweepEffect, undefined);
      if (redispatchEffect === undefined || sweepEffect === undefined) return;

      // Drive the service from the same built context: identical instance to
      // the one the registration captured, but its result is observable.
      const redispatch = Context.get(context, FleetRedispatch.FleetRedispatch);
      const round = yield* redispatch.tick;
      assert.deepEqual(
        round.awaitingMachine.map((entry) => entry.taskId),
        ["child-a"],
      );
      yield* sweepEffect;

      const rows = yield* sql<{ readonly stale_reason: string | null }>`
        SELECT stale_reason FROM fleet_summary_rows
        WHERE repo = 'example/one' AND issue = 7 AND task_id = 'child-a'
      `;
      // The sweep reads "awaiting machine" only if it shares the instance the
      // redispatch wrote its awaiting set into.
      assert.strictEqual(rows[0]?.stale_reason, "awaiting machine");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
