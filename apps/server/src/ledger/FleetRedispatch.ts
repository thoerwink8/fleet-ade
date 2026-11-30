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

/** Mirrors the lease write side: a heartbeat older than this means the machine is gone. */
const ENVIRONMENT_ONLINE_TTL_MS = 90_000;
/** Active leases one machine may hold before redispatch treats it as full. */
const MACHINE_ACTIVE_LEASE_CAP = 4;
export interface FleetRedispatchConfig {
  readonly enabled: boolean;
}

/** Off until the executor side exists: enabled without it, reassigned leases spin attempt numbers while nobody works. */
export class FleetRedispatchConfigService extends Context.Service<
  FleetRedispatchConfigService,
  FleetRedispatchConfig
>()("t3/ledger/FleetRedispatch/FleetRedispatchConfigService") {}

export interface ClaimRow {
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly claimed_by: string;
  readonly holder_environment: string | null;
  readonly lease_until: string;
  readonly attempt: number;
  readonly fencing: string | null;
  readonly state: string | null;
  readonly parent_task_id: string | null;
  readonly task_status: FleetTaskStatus;
  readonly picked_up: number;
}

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

const leaseHeld = (row: ClaimRow, nowMs: number) =>
  row.state === "running" && Date.parse(row.lease_until) > nowMs;

/** Terminal per-attempt truth: completed and cancelled never re-enter dispatch. */
const terminal = (status: FleetTaskStatus) => status === "completed" || status === "cancelled";

// Exported so a test can drive two writers over one expired snapshot
// deterministically: the WHERE clause re-verifies the exact snapshot inside
// the write transaction, so a racing round cannot produce a second attempt.
export const writeAssignmentAttempt = Effect.fn("FleetRedispatch.writeAssignmentAttempt")(
  function* (
    sql: SqlClient.SqlClient,
    row: ClaimRow,
    target: string,
    nowIso: string,
    leaseUntil: string,
  ) {
    const attempt = row.attempt + 1;
    const updated = yield* sql<{ readonly attempt: number }>`
      UPDATE node_claims SET
        claimed_by = ${FleetTasks.REDISPATCH_HOLDER}, holder_environment = ${target},
        lease_until = ${leaseUntil}, executor = 'fleet', state = 'running',
        fencing = ${String(attempt)}, attempt = ${attempt},
        claim_idempotency_key = ${`redispatch\n${row.repo}\n${row.issue}\n${row.task_id}\n${row.attempt}`},
        renew_idempotency_key = NULL, renew_lease_until = NULL,
        release_idempotency_key = NULL, task_status = 'working', picked_up = 0
      WHERE repo = ${row.repo} AND issue = ${row.issue} AND task_id = ${row.task_id}
        AND attempt = ${row.attempt} AND state IS ${row.state}
        AND claimed_by = ${row.claimed_by}
        AND holder_environment IS ${row.holder_environment}
        AND lease_until = ${row.lease_until}
        AND task_status = ${row.task_status}
        AND parent_task_id IS ${row.parent_task_id}
        AND NOT (state = 'running' AND lease_until > ${nowIso})
      RETURNING attempt
    `;
    return updated[0]?.attempt === attempt ? attempt : null;
  },
);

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
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const snapshot = yield* terms
      .read(CoordinatorTerm.FLEET_TERM_KEY)
      .pipe(Effect.mapError(storageError));
    // A machine that no longer decides must not keep its stale awaiting set:
    // its own sweep reads that memory and would keep marking rows forever.
    if (snapshot.term > 0 && snapshot.coordinatorId !== fleetId) {
      yield* summary.setAwaitingMachine([]).pipe(Effect.mapError(asFleetClaimsError));
      yield* summary.setRedispatchCapped([]).pipe(Effect.mapError(asFleetClaimsError));
      return { coordinator: false, assigned: [], awaitingMachine: [] };
    }
    if (!config.enabled) {
      // Not deciding is not being the coordinator either; nothing reads this
      // flag for authority, but a lying one invites the wrong conclusion.
      yield* summary.setAwaitingMachine([]).pipe(Effect.mapError(asFleetClaimsError));
      yield* summary.setRedispatchCapped([]).pipe(Effect.mapError(asFleetClaimsError));
      return { coordinator: false, assigned: [], awaitingMachine: [] };
    }

    const scan = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<ClaimRow>`
            SELECT repo, issue, task_id, claimed_by, holder_environment, lease_until, attempt,
              fencing, state, parent_task_id, task_status, picked_up
            FROM node_claims
          `;
          const heartbeatCutoff = DateTime.formatIso(
            DateTime.makeUnsafe(nowMs - ENVIRONMENT_ONLINE_TTL_MS),
          );
          const heartbeats = yield* sql<{
            readonly environment_id: string;
            readonly accepts_json: string | null;
          }>`
            SELECT environment_id, accepts_json FROM fleet_environment_heartbeats
            WHERE last_seen > ${heartbeatCutoff}
          `;
          return { rows, heartbeats };
        }),
      )
      .pipe(Effect.mapError(storageError));

    const rowsByKey = new Map(scan.rows.map((row) => [keyOf(row), row]));
    // Walk up the chain: a completed, cancelled, missing or cyclic parent ends
    // the line, so its subtasks never re-enter dispatch. An expired or released
    // parent does not end it; that is the parent's own takeover problem.
    const parentEnded = (row: ClaimRow) => {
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

    // Candidates are machines the fleet can still hear that declared the row's
    // repository; the coordinator counts only through its own declared heartbeat.
    // Capacity is the machine's active leases, the only load the coordinator sees.
    const online = scan.heartbeats.map((row) => ({
      environmentId: row.environment_id,
      accepts: FleetTasks.parseAccepts(row.accepts_json),
    }));
    // Assignments inside this round count toward load immediately, or one round
    // would pile every expired subtask onto the same least-loaded machine.
    const loads = new Map<string, number>();
    for (const row of scan.rows) {
      if (row.holder_environment !== null && leaseHeld(row, nowMs)) {
        loads.set(row.holder_environment, (loads.get(row.holder_environment) ?? 0) + 1);
      }
    }
    const selectMachine = (repo: string) => {
      // Load decides first; on ties a dedicated executor beats the coordinator,
      // which already carries the control plane.
      const candidates = online
        .filter((machine) => FleetTasks.acceptsRepo(machine.accepts, repo))
        .map(({ environmentId }) => ({ environmentId, load: loads.get(environmentId) ?? 0 }))
        .filter((candidate) => candidate.load < activeLeaseCap)
        .toSorted(
          (left, right) =>
            left.load - right.load ||
            Number(left.environmentId === fleetId) - Number(right.environmentId === fleetId) ||
            left.environmentId.localeCompare(right.environmentId),
        );
      return candidates[0]?.environmentId;
    };
    const leaseUntil = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 90_000));
    const assigned: Array<RedispatchAssignment> = [];
    const awaitingMachine: Array<FleetClaimKey> = [];

    // The cap mark is this loop's memory like the awaiting set: it decides
    // which rows the sweep may still mark, so it lives and dies with the feature
    // flag and the term, never with a bare SQL shape.
    const redispatchCapped: Array<FleetClaimKey> = [];
    for (const row of scan.rows) {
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

    for (const row of scan.rows.toSorted((left, right) =>
      keyOf(left).localeCompare(keyOf(right)),
    )) {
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
      const target = selectMachine(row.repo);
      if (target === undefined) {
        awaitingMachine.push({ repo: row.repo, issue: row.issue, taskId: row.task_id });
        continue;
      }
      const attempt = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* fleetClaims.requireCoordinator;
            return yield* writeAssignmentAttempt(sql, row, target, nowIso, leaseUntil);
          }),
        )
        .pipe(Effect.mapError(asFleetClaimsError));
      if (attempt !== null) {
        // A machine back online is a valid takeover target for a row it dropped;
        // fencing, not machine identity, rejects the old attempt.
        loads.set(target, (loads.get(target) ?? 0) + 1);
        assigned.push({
          repo: row.repo,
          issue: row.issue,
          taskId: row.task_id,
          environmentId: target,
          attempt,
        });
      }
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

export const layer = Layer.effect(FleetRedispatch, make(MACHINE_ACTIVE_LEASE_CAP)).pipe(
  Layer.provide(LedgerDb.layer),
);

export const layerForTest = (
  filename = ":memory:",
  fleetId = "coordinator",
  activeLeaseCap = MACHINE_ACTIVE_LEASE_CAP,
  config: FleetRedispatchConfig = { enabled: true },
) =>
  Layer.effect(FleetRedispatch, make(activeLeaseCap)).pipe(
    Layer.provideMerge(FleetClaims.layerForTest(filename, fleetId)),
    Layer.provideMerge(FleetSummary.layerForTest(filename)),
    Layer.provide(Layer.succeed(FleetRedispatchConfigService, config)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(fleetId)),
      }),
    ),
  );
