import {
  EnvironmentId,
  FleetClaimsError,
  type FleetTaskControlClaim,
  type FleetTaskControlInput,
  type FleetTaskControlRefusal,
  type FleetTaskControlResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FleetSummary from "./FleetSummary.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as LedgerDb from "./LedgerDb.ts";
import * as FleetTasks from "./FleetTasks.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

export class FleetTaskControl extends Context.Service<
  FleetTaskControl,
  {
    /** Cancel one attempt of a subtask. Repeating it, or racing it, takes effect once. */
    readonly stop: (
      input: FleetTaskControlInput,
    ) => Effect.Effect<FleetTaskControlResult, FleetClaimsError>;
    /** Hand a stopped, failed, interrupted or lease-less subtask to a machine again. Not bound by the automatic attempt cap. */
    readonly redispatch: (
      input: FleetTaskControlInput,
    ) => Effect.Effect<FleetTaskControlResult, FleetClaimsError>;
  }
>()("t3/ledger/FleetTaskControl") {}

const claimOf = (row: FleetTasks.ClaimRow): FleetTaskControlClaim => ({
  attempt: row.attempt,
  taskStatus: row.task_status,
  ...(row.state === null ? {} : { state: row.state }),
  ...(row.holder_environment === null ? {} : { holderEnvironment: row.holder_environment }),
  leaseUntil: row.lease_until,
});

const refused = (
  reason: FleetTaskControlRefusal,
  row?: FleetTasks.ClaimRow,
): FleetTaskControlResult => ({
  outcome: "refused",
  reason,
  ...(row === undefined ? {} : { claim: claimOf(row) }),
});

const make = Effect.fn("FleetTaskControl.make")(function* (activeLeaseCap: number) {
  const sql = yield* SqlClient.SqlClient;
  const claims = yield* FleetClaims.FleetClaims;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const summary = yield* FleetSummary.FleetSummary;
  const fleetId = yield* environment.getEnvironmentId;

  const isFleetClaimsError = Schema.is(FleetClaimsError);
  const asFleetClaimsError = (error: unknown) =>
    isFleetClaimsError(error)
      ? error
      : new FleetClaimsError({
          reason: "storage",
          message: "Fleet task control storage is unavailable.",
          cause: error,
        });

  const readRow = (input: FleetTaskControlInput) =>
    sql<FleetTasks.ClaimRow>`
      SELECT * FROM node_claims
      WHERE repo = ${input.repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
    `.pipe(Effect.map((rows) => rows[0]));

  // Terminal ancestors end the line, as in the automatic round: a missing or
  // cyclic parent counts as ended because nothing can ever resume it.
  const parentEnded = Effect.fn("FleetTaskControl.parentEnded")(function* (
    row: FleetTasks.ClaimRow,
  ) {
    const visited = new Set<string>([row.task_id]);
    let parentId = row.parent_task_id;
    while (parentId !== null) {
      const parent = yield* readRow({
        repo: row.repo,
        issue: row.issue,
        taskId: parentId,
        expectedAttempt: 0,
      });
      if (parent === undefined) return true;
      if (parent.task_status === "completed" || parent.task_status === "cancelled") return true;
      if (visited.has(parent.task_id)) return true;
      visited.add(parent.task_id);
      parentId = parent.parent_task_id;
    }
    return false;
  });

  // Every write decision runs in one transaction behind the coordinator check.
  // `not-coordinator` is an answer for the caller, not a failure.
  const guarded = <E>(
    body: Effect.Effect<FleetTaskControlResult, E>,
  ): Effect.Effect<FleetTaskControlResult, FleetClaimsError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* claims.requireCoordinator;
          return yield* body;
        }),
      )
      .pipe(
        Effect.catch((error) =>
          isFleetClaimsError(error) && error.reason === "not-coordinator"
            ? Effect.succeed(refused("not-coordinator"))
            : Effect.fail(asFleetClaimsError(error)),
        ),
      );

  const stop = Effect.fn("FleetTaskControl.stop")((input: FleetTaskControlInput) =>
    summary.withPublishLock(
      guarded(
        Effect.gen(function* () {
          const row = yield* readRow(input);
          if (row === undefined || row.parent_task_id === null) return refused("not-subtask", row);
          if (row.attempt !== input.expectedAttempt)
            return { outcome: "already", claim: claimOf(row) };
          if (row.task_status === "completed") return refused("completed", row);
          if (row.task_status === "cancelled") return { outcome: "already", claim: claimOf(row) };
          const synthesizedHolder = yield* summary
            .synthesizedHolderOf(sql, { repo: row.repo, issue: row.issue, taskId: row.task_id })
            .pipe(Effect.mapError(asFleetClaimsError));
          yield* sql`
          UPDATE node_claims SET task_status = 'cancelled', state = 'released'
          WHERE repo = ${row.repo} AND issue = ${row.issue} AND task_id = ${row.task_id}
            AND attempt = ${input.expectedAttempt}
            AND task_status NOT IN ('completed', 'cancelled')
        `;
          // Stopping ends the synthesized row (the claim leaves `running`), so an open
          // board is told to drop it instead of waiting for the next snapshot.
          if (synthesizedHolder !== undefined) {
            yield* summary
              .announceRemovedRow(
                sql,
                { repo: row.repo, issue: row.issue, taskId: row.task_id },
                synthesizedHolder,
              )
              .pipe(Effect.mapError(asFleetClaimsError));
          }
          const after = yield* readRow(input);
          return { outcome: "done", claim: claimOf(after ?? row) } as const;
        }),
      ),
    ),
  );

  // The summary lock wraps the whole transaction: the announced change is
  // published on commit, and must not interleave with another writer's publish.
  // Nothing inside `guarded` takes this lock, so it is never re-entered.
  const redispatch = Effect.fn("FleetTaskControl.redispatch")((input: FleetTaskControlInput) =>
    summary.withPublishLock(
      guarded(
        Effect.gen(function* () {
          const row = yield* readRow(input);
          if (row === undefined || row.parent_task_id === null) return refused("not-subtask", row);
          if (row.attempt !== input.expectedAttempt)
            return { outcome: "already", claim: claimOf(row) };
          if (row.task_status === "completed") return refused("completed", row);
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (row.state === "running" && Date.parse(row.lease_until) > nowMs) {
            return refused("still-running", row);
          }
          if (yield* parentEnded(row)) return refused("parent-ended", row);
          const outcome = yield* FleetTasks.assign(sql, claims.requireCoordinator, fleetId, row, {
            activeLeaseCap,
          });
          if (outcome.outcome === "assigned") {
            yield* summary
              .announceAssignedRow(
                sql,
                {
                  repo: row.repo,
                  issue: row.issue,
                  taskId: row.task_id,
                },
                FleetTasks.synthesizedHolder(row),
              )
              .pipe(Effect.mapError(asFleetClaimsError));
          }
          if (outcome.outcome === "no-machine") return refused("no-machine", row);
          // The row was read in this transaction, so a stale write means the
          // snapshot moved under it; the caller's view is out of date.
          const after = yield* readRow(input);
          return {
            outcome: outcome.outcome === "assigned" ? "done" : "already",
            claim: claimOf(after ?? row),
          } as const;
        }),
      ),
    ),
  );

  return FleetTaskControl.of({ stop, redispatch });
});

export const layer = Layer.effect(FleetTaskControl, make(FleetTasks.MACHINE_ACTIVE_LEASE_CAP)).pipe(
  Layer.provideMerge(FleetSummary.layer),
  Layer.provideMerge(FleetClaims.layer),
  Layer.provide(LedgerDb.layer),
);

export const layerForTest = (
  filename = ":memory:",
  fleetId = "coordinator",
  activeLeaseCap = FleetTasks.MACHINE_ACTIVE_LEASE_CAP,
) =>
  Layer.effect(FleetTaskControl, make(activeLeaseCap)).pipe(
    // The summary shares the claims connection: announced changes and claim
    // writes commit in one transaction, like production's single ledger client.
    Layer.provideMerge(FleetClaims.layerForTest(filename, fleetId)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(fleetId)),
      }),
    ),
  );
