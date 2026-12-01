import {
  EnvironmentId,
  type FleetClaimKey,
  FleetClaimsError,
  FLEET_TASK_ATTEMPT_CAP,
  type FleetTaskStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTasks from "./FleetTasks.ts";
import * as NodeReads from "./nodeReads.ts";
import * as LedgerDb from "./LedgerDb.ts";

export interface FleetRedispatchConfig {
  readonly enabled: boolean;
}

/** Off until the executor side exists: enabled without it, reassigned leases spin attempt numbers while nobody works. */
export class FleetRedispatchConfigService extends Context.Service<
  FleetRedispatchConfigService,
  FleetRedispatchConfig
>()("t3/ledger/FleetRedispatch/FleetRedispatchConfigService") {}

export interface RedispatchAssignment {
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly environmentId: string;
  readonly attempt: number;
}

export interface RedispatchTickResult {
  readonly coordinator: boolean;
  readonly assigned: ReadonlyArray<RedispatchAssignment>;
  /** Expired subtasks that stayed undispatched because no online machine had capacity. */
  readonly awaitingMachine: ReadonlyArray<FleetClaimKey>;
}

export class FleetRedispatch extends Context.Service<
  FleetRedispatch,
  {
    /** One decision round. A machine that does not hold the coordinator term answers empty. */
    readonly tick: Effect.Effect<RedispatchTickResult, FleetClaimsError>;
  }
>()("t3/ledger/FleetRedispatch") {}

const keyOf = (row: { readonly repo: string; readonly issue: number; readonly task_id: string }) =>
  `${row.repo}\n${row.issue}\n${row.task_id}`;

const leaseHeld = (row: FleetTasks.ClaimRow, nowMs: number) =>
  row.state === "running" && Date.parse(row.lease_until) > nowMs;

/** Terminal per-attempt truth: completed and cancelled never re-enter dispatch. */
const terminal = (status: FleetTaskStatus) => status === "completed" || status === "cancelled";

const make = Effect.fn("FleetRedispatch.make")(function* (activeLeaseCap: number) {
  const sql = yield* SqlClient.SqlClient;
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const fleetClaims = yield* FleetClaims.FleetClaims;
  const summary = yield* FleetSummary.FleetSummary;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fleetId = yield* environment.getEnvironmentId;
  const config = yield* FleetRedispatchConfigService;
  yield* NodeReads.migrate;

  const storageError = (cause: unknown) =>
    new FleetClaimsError({
      reason: "storage",
      message: "Fleet redispatch storage is unavailable.",
      cause,
    });
  const isFleetClaimsError = Schema.is(FleetClaimsError);
  const asFleetClaimsError = (error: unknown) =>
    isFleetClaimsError(error) ? error : storageError(error);

  // Effect.gen, not Effect.fn: the interface holds the effect itself, so there is
  // no reusable call site to name. The span keeps the trace boundary.
  const tick = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* terms
      .read(CoordinatorTerm.FLEET_TERM_KEY)
      .pipe(Effect.mapError(storageError));
    // A machine that no longer decides must not keep its stale awaiting set:
    // its own sweep reads that memory and would keep marking rows forever.
    // Term 0 means nobody holds the fleet, so this machine is not deciding either.
    if (snapshot.term === 0 || snapshot.coordinatorId !== fleetId || !config.enabled) {
      // Not deciding is not being the coordinator either; nothing reads this
      // flag for authority, but a lying one invites the wrong conclusion.
      yield* summary.setAwaitingMachine([]).pipe(Effect.mapError(asFleetClaimsError));
      yield* summary.setRedispatchCapped([]).pipe(Effect.mapError(asFleetClaimsError));
      return { coordinator: false, assigned: [], awaitingMachine: [] };
    }

    const rows = yield* sql<FleetTasks.ClaimRow>`
      SELECT * FROM node_claims
    `.pipe(Effect.mapError(storageError));

    const rowsByKey = new Map(rows.map((row) => [keyOf(row), row]));
    // Walk up the chain: a completed, cancelled, missing or cyclic parent ends
    // the line, so its subtasks never re-enter dispatch. An expired or released
    // parent does not end it; that is the parent's own takeover problem.
    const parentEnded = (row: FleetTasks.ClaimRow) => {
      const visited = new Set<string>([keyOf(row)]);
      let parentId = row.parent_task_id;
      while (parentId !== null) {
        const parent = rowsByKey.get(`${row.repo}\n${row.issue}\n${parentId}`);
        if (parent === undefined) return true;
        if (terminal(parent.task_status)) return true;
        if (!visited.add(keyOf(parent))) return true;
        parentId = parent.parent_task_id;
      }
      return false;
    };

    const assigned: Array<RedispatchAssignment> = [];
    const awaitingMachine: Array<FleetClaimKey> = [];

    // The cap mark is this loop's memory like the awaiting set: it decides
    // which rows the sweep may still mark, so it lives and dies with the feature
    // flag and the term, never with a bare SQL shape.
    const redispatchCapped: Array<FleetClaimKey> = [];
    for (const row of rows) {
      if (
        row.parent_task_id !== null &&
        row.attempt >= FLEET_TASK_ATTEMPT_CAP &&
        (row.task_status === "failed" ||
          row.task_status === "interrupted" ||
          (row.task_status === "working" && !leaseHeld(row, nowMs)))
      ) {
        redispatchCapped.push({ repo: row.repo, issue: row.issue, taskId: row.task_id });
      }
    }

    for (const row of rows.toSorted((left, right) => keyOf(left).localeCompare(keyOf(right)))) {
      if (row.parent_task_id === null) continue;
      if (terminal(row.task_status)) continue;
      if (leaseHeld(row, nowMs)) continue;
      // Someone stopped it; restarting automatically would undo that decision.
      if (row.task_status === "interrupted") continue;
      // One attempt budget for every state, or an unworked row spins forever.
      if (row.attempt >= FLEET_TASK_ATTEMPT_CAP) continue;
      // Assigned but never picked up: the target cannot execute, so moving on to
      // the next machine would only burn the budget and hide that.
      if (
        row.task_status === "working" &&
        row.claimed_by === FleetTasks.REDISPATCH_HOLDER &&
        row.picked_up === 0
      ) {
        continue;
      }
      if (parentEnded(row)) continue;
      // Lock outside the transaction: the announced change publishes on commit and
      // must not interleave with another writer's publish. The tick holds no
      // summary lock itself, and announce never takes it, so no re-entry.
      const outcome = yield* summary
        .withPublishLock(
          sql.withTransaction(
            Effect.gen(function* () {
              const assigned = yield* FleetTasks.assign(
                sql,
                fleetClaims.requireCoordinator,
                fleetId,
                row,
                { activeLeaseCap },
              );
              if (assigned.outcome === "assigned") {
                yield* summary.announceAssignedRow(
                  sql,
                  {
                    repo: row.repo,
                    issue: row.issue,
                    taskId: row.task_id,
                  },
                  row.claimed_by === FleetTasks.REDISPATCH_HOLDER && row.picked_up === 0
                    ? (row.holder_environment ?? undefined)
                    : undefined,
                );
              }
              return assigned;
            }),
          ),
        )
        .pipe(Effect.mapError(asFleetClaimsError));
      if (outcome.outcome === "assigned") {
        assigned.push({
          repo: row.repo,
          issue: row.issue,
          taskId: row.task_id,
          environmentId: outcome.environmentId,
          attempt: outcome.attempt,
        });
      } else if (outcome.outcome === "no-machine") {
        awaitingMachine.push({ repo: row.repo, issue: row.issue, taskId: row.task_id });
      }
      // A stale snapshot leaves the row for a later round: the racing writer
      // already moved it, so this round records neither assignment nor waiting.
    }

    yield* summary.setAwaitingMachine(awaitingMachine).pipe(Effect.mapError(asFleetClaimsError));
    yield* summary.setRedispatchCapped(redispatchCapped).pipe(Effect.mapError(asFleetClaimsError));
    return { coordinator: true, assigned, awaitingMachine };
  }).pipe(
    // A failed round must not strand the awaiting set either: whatever the
    // sweep reads next reflects this round saw nothing dispatchable. A clear
    // that itself fails must not mask the round's own error.
    Effect.onError(() =>
      Effect.all([summary.setAwaitingMachine([]), summary.setRedispatchCapped([])]).pipe(
        Effect.mapError(asFleetClaimsError),
        Effect.orElseSucceed(() => undefined),
        Effect.asVoid,
      ),
    ),
    Effect.withSpan("FleetRedispatch.tick"),
  );

  return FleetRedispatch.of({ tick });
});

export const layer = Layer.effect(FleetRedispatch, make(FleetTasks.MACHINE_ACTIVE_LEASE_CAP)).pipe(
  Layer.provide(LedgerDb.layer),
);

export const layerForTest = (
  filename = ":memory:",
  fleetId = "coordinator",
  activeLeaseCap = FleetTasks.MACHINE_ACTIVE_LEASE_CAP,
  config: FleetRedispatchConfig = { enabled: true },
) =>
  Layer.effect(FleetRedispatch, make(activeLeaseCap)).pipe(
    // The summary shares the claims connection: announced changes and claim
    // writes commit in one transaction, like production's single ledger client.
    Layer.provideMerge(FleetSummary.layerShared()),
    Layer.provideMerge(FleetClaims.layerForTest(filename, fleetId)),
    Layer.provide(Layer.succeed(FleetRedispatchConfigService, config)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(fleetId)),
      }),
    ),
  );
