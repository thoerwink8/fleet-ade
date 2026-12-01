import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EnvironmentId,
  FleetClaim,
  FleetClaimClaimInput,
  FleetClaimClaimResult,
  FleetClaimHeartbeatInput,
  FleetClaimHeartbeatItemResult,
  FleetClaimHeartbeatResult,
  FleetClaimsError,
  FleetClaimKey,
  FleetClaimLeaseInput,
  FleetClaimLeaseResult,
  FleetClaimStatusInput,
  FleetClaimStatusResult,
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
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTasks from "./FleetTasks.ts";
import * as NodeClaims from "./nodeClaims.ts";
import * as NodeReads from "./nodeReads.ts";
import * as LedgerDb from "./LedgerDb.ts";

const FLEET_LEASE_TTL_MS = 90_000;
const isFleetClaimsError = Schema.is(FleetClaimsError);
interface ClaimRow {
  readonly fleet_id: string;
  readonly repo: string;
  readonly issue: number;
  readonly task_id: string;
  readonly claimed_by: string;
  readonly holder_environment: string | null;
  readonly lease_until: string;
  readonly attempt: number;
  readonly fencing: string | null;
  readonly state: string | null;
  readonly claim_idempotency_key: string | null;
  readonly renew_idempotency_key: string | null;
  readonly renew_lease_until: string | null;
  readonly release_idempotency_key: string | null;
  readonly parent_task_id: string | null;
  readonly task_status: FleetTaskStatus;
  readonly picked_up: number;
}

/** Session is who called. Environment is the machine, and renewal trusts only that. */
export interface FleetCaller {
  readonly sessionId: string;
  readonly environmentId: string;
}
export interface FleetClaimConfirmInput {
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly attempt: number;
  readonly fencing: string;
}

export type FleetLeaseHoldConfirmation = "held" | "missing" | "mismatch";

export class FleetClaims extends Context.Service<
  FleetClaims,
  {
    readonly claim: (
      caller: FleetCaller,
      input: FleetClaimClaimInput,
      options?: { readonly leaseMs: number },
    ) => Effect.Effect<FleetClaimClaimResult, FleetClaimsError>;
    readonly renew: (
      caller: FleetCaller,
      input: FleetClaimLeaseInput,
    ) => Effect.Effect<FleetClaimLeaseResult, FleetClaimsError>;
    readonly release: (
      caller: FleetCaller,
      input: FleetClaimLeaseInput,
    ) => Effect.Effect<FleetClaimLeaseResult, FleetClaimsError>;
    readonly reportStatus: (
      caller: FleetCaller,
      input: FleetClaimStatusInput,
    ) => Effect.Effect<FleetClaimStatusResult, FleetClaimsError>;
    /**
     * Read-only lease check for a write that is about to leave this machine.
     * Expiry and release alone do not forfeit the row: nothing else can hold it
     * until a new claim bumps the attempt, and that bump is what flips the answer.
     */
    readonly confirm: (
      input: FleetClaimConfirmInput,
    ) => Effect.Effect<FleetLeaseHoldConfirmation, FleetClaimsError>;
    readonly heartbeat: (
      environmentId: string,
      input: FleetClaimHeartbeatInput,
      recordEnvironmentHeartbeat?: boolean,
      sessionId?: string,
    ) => Effect.Effect<FleetClaimHeartbeatResult, FleetClaimsError>;
    /** Reject when another machine holds the coordinator term. Compose inside the write transaction. */
    readonly requireCoordinator: Effect.Effect<void, FleetClaimsError>;
  }
>()("t3/ledger/FleetClaims") {}

const make = Effect.fn("FleetClaims.make")(function* (leaseTtlMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const summary = yield* FleetSummary.FleetSummary;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fleetId = yield* environment.getEnvironmentId;
  yield* NodeReads.migrate;

  const storageError = (cause: unknown) =>
    new FleetClaimsError({
      reason: "storage",
      message: "Fleet claims storage is unavailable.",
      cause,
    });
  // Read inside the write transaction so a handover cannot slip between the check and the write.
  const requireCoordinator: Effect.Effect<void, FleetClaimsError> = terms
    .read(CoordinatorTerm.FLEET_TERM_KEY)
    .pipe(
      Effect.mapError(storageError),
      Effect.flatMap((snapshot) =>
        snapshot.term > 0 && snapshot.coordinatorId !== fleetId
          ? Effect.fail(
              new FleetClaimsError({
                reason: "not-coordinator",
                message: `This environment is not the fleet coordinator; the coordinator is ${snapshot.coordinatorId}.`,
              }),
            )
          : Effect.void,
      ),
    );
  const asFleetClaimsError = (error: unknown) =>
    isFleetClaimsError(error) ? error : storageError(error);
  const canonicalRepo = Effect.fn("FleetClaims.canonicalRepo")(function* (repo: string) {
    if (!NodeClaims.REPO.test(repo)) {
      return yield* new FleetClaimsError({
        reason: "unknown-repo",
        message: "The repository is not registered for this environment.",
      });
    }
    const [owner, name] = repo.split("/");
    const rows = yield* sql<{ readonly owner: string; readonly name: string }>`
      SELECT owner, name FROM repos
      WHERE lower(owner) = lower(${owner}) AND lower(name) = lower(${name})
      LIMIT 1
    `.pipe(Effect.mapError(storageError));
    const registered = rows[0];
    if (registered === undefined) {
      return yield* new FleetClaimsError({
        reason: "unknown-repo",
        message: "The repository is not registered for this environment.",
      });
    }
    return `${registered.owner}/${registered.name}`;
  });
  const read = (key: FleetClaimKey) =>
    sql<ClaimRow>`
      SELECT fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, attempt,
        fencing, state, claim_idempotency_key, renew_idempotency_key, renew_lease_until,
        release_idempotency_key, parent_task_id, task_status, picked_up
      FROM node_claims
      WHERE repo = ${key.repo} AND issue = ${key.issue} AND task_id = ${key.taskId}
    `.pipe(Effect.mapError(storageError));
  const toClaim = (row: ClaimRow): FleetClaim => ({
    fleetId: row.fleet_id,
    repo: row.repo,
    issue: row.issue,
    taskId: row.task_id,
    holder: row.claimed_by,
    attempt: row.attempt,
    fencing: row.fencing ?? String(row.attempt),
    leaseUntil: row.lease_until,
    ...(row.holder_environment === null ? {} : { holderEnvironment: row.holder_environment }),
    ...(row.parent_task_id === null ? {} : { parentTaskId: row.parent_task_id }),
    status: row.task_status,
  });
  const sameEnvironment = (row: ClaimRow, caller: FleetCaller) =>
    row.holder_environment === row.claimed_by
      ? row.claimed_by === caller.sessionId
      : row.holder_environment === caller.environmentId;
  const itemResult = (
    item: {
      readonly repo: string;
      readonly issue: number;
      readonly taskId: string;
      readonly attempt: number;
      readonly fencing: string;
    },
    outcome: FleetClaimHeartbeatItemResult["outcome"],
    claim: FleetClaim | null,
  ): FleetClaimHeartbeatItemResult => ({
    repo: item.repo,
    issue: item.issue,
    taskId: item.taskId,
    attempt: item.attempt,
    outcome,
    claim,
  });

  const claim = Effect.fn("FleetClaims.claim")(function* (
    caller: FleetCaller,
    input: FleetClaimClaimInput,
    options?: { readonly leaseMs: number },
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const leaseUntil = DateTime.formatIso(
      DateTime.makeUnsafe(now + (options?.leaseMs ?? leaseTtlMs)),
    );
    const repo = yield* canonicalRepo(input.repo);
    const key = { ...input, repo };
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCoordinator;
          const current = (yield* read(key))[0];
          const active =
            current !== undefined &&
            current.state === "running" &&
            Date.parse(current.lease_until) > now;
          if (
            current !== undefined &&
            sameEnvironment(current, caller) &&
            current.claim_idempotency_key === input.idempotencyKey
          ) {
            return active
              ? { outcome: "claimed" as const, claim: toClaim(current) }
              : { outcome: "stale" as const, claim: null };
          }
          if (
            input.parentTaskId !== undefined &&
            (input.parentTaskId === input.taskId ||
              (current !== undefined &&
                current.parent_task_id !== null &&
                current.parent_task_id !== input.parentTaskId))
          ) {
            return yield* new FleetClaimsError({
              reason: "parent-mismatch",
              message: "The parent task id does not match the registered parent of this task.",
            });
          }
          if (active) {
            return {
              outcome: "already-held" as const,
              claim: sameEnvironment(current, caller) ? toClaim(current) : null,
            };
          }
          if (
            current !== undefined &&
            current.task_status === "completed" &&
            current.parent_task_id !== null
          ) {
            return {
              outcome: "already-completed" as const,
              claim: sameEnvironment(current, caller) ? toClaim(current) : null,
            };
          }
          const attempt = (current?.attempt ?? 0) + 1;
          const fencing = String(attempt);
          const parentTaskId = input.parentTaskId ?? current?.parent_task_id ?? null;
          yield* sql`
            INSERT INTO node_claims (
              fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
              state, fencing, attempt, claim_idempotency_key, renew_idempotency_key,
              renew_lease_until, release_idempotency_key, parent_task_id, task_status
            ) VALUES (
              ${fleetId}, ${repo}, ${input.issue}, ${input.taskId}, ${caller.sessionId},
              ${caller.environmentId}, ${leaseUntil}, 'fleet', 'running', ${fencing}, ${attempt},
              ${input.idempotencyKey}, NULL, NULL, NULL, ${parentTaskId}, 'working'
            ) ON CONFLICT(repo, issue, task_id) DO UPDATE SET
              fleet_id = excluded.fleet_id, claimed_by = excluded.claimed_by,
              holder_environment = excluded.holder_environment,
              lease_until = excluded.lease_until, executor = excluded.executor,
              state = excluded.state, fencing = excluded.fencing, attempt = excluded.attempt,
              claim_idempotency_key = excluded.claim_idempotency_key,
              renew_idempotency_key = NULL, renew_lease_until = NULL, release_idempotency_key = NULL,
              parent_task_id = COALESCE(node_claims.parent_task_id, excluded.parent_task_id),
              task_status = 'working', pickup_failure = NULL
          `;
          return {
            outcome: "claimed" as const,
            claim: {
              fleetId,
              repo,
              issue: input.issue,
              taskId: input.taskId,
              holder: caller.sessionId,
              holderEnvironment: caller.environmentId,
              attempt,
              fencing,
              leaseUntil,
              ...(parentTaskId === null ? {} : { parentTaskId }),
              status: "working" as const,
            },
          };
        }),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
  });

  const renew = Effect.fn("FleetClaims.renew")(function* (
    caller: FleetCaller,
    input: FleetClaimLeaseInput,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const leaseUntil = DateTime.formatIso(DateTime.makeUnsafe(now + leaseTtlMs));
    const repo = yield* canonicalRepo(input.repo);
    const key = { ...input, repo };
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCoordinator;
          const current = (yield* read(key))[0];
          const matches =
            current !== undefined &&
            sameEnvironment(current, caller) &&
            current.attempt === input.attempt &&
            current.fencing === input.fencing;
          const active =
            matches && current.state === "running" && Date.parse(current.lease_until) > now;
          if (!active || current === undefined) return { outcome: "stale" as const, claim: null };
          if (
            current.renew_idempotency_key === input.idempotencyKey &&
            current.renew_lease_until !== null
          ) {
            return {
              outcome: "renewed" as const,
              claim: toClaim({ ...current, lease_until: current.renew_lease_until }),
            };
          }
          yield* sql`
            UPDATE node_claims SET lease_until = ${leaseUntil},
              renew_idempotency_key = ${input.idempotencyKey}, renew_lease_until = ${leaseUntil}
            WHERE repo = ${repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
              AND attempt = ${input.attempt} AND fencing = ${input.fencing} AND state = 'running'
              AND ((holder_environment = claimed_by AND claimed_by = ${caller.sessionId})
                OR (holder_environment != claimed_by AND holder_environment = ${caller.environmentId}))
          `;
          return {
            outcome: "renewed" as const,
            claim: toClaim({
              ...current,
              lease_until: leaseUntil,
              renew_idempotency_key: input.idempotencyKey,
              renew_lease_until: leaseUntil,
            }),
          };
        }),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
  });

  const release = Effect.fn("FleetClaims.release")(function* (
    caller: FleetCaller,
    input: FleetClaimLeaseInput,
  ) {
    const repo = yield* canonicalRepo(input.repo);
    const key = { ...input, repo };
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCoordinator;
          const current = (yield* read(key))[0];
          const matches =
            current !== undefined &&
            sameEnvironment(current, caller) &&
            current.attempt === input.attempt &&
            current.fencing === input.fencing;
          if (!matches || current.state !== "running") {
            return { outcome: "stale" as const, claim: null };
          }
          yield* sql`
            UPDATE node_claims SET state = 'released', release_idempotency_key = ${input.idempotencyKey}
            WHERE repo = ${repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
              AND attempt = ${input.attempt} AND fencing = ${input.fencing} AND state = 'running'
              AND ((holder_environment = claimed_by AND claimed_by = ${caller.sessionId})
                OR (holder_environment != claimed_by AND holder_environment = ${caller.environmentId}))
          `;
          return { outcome: "released" as const, claim: null };
        }),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
  });

  const reportStatus = Effect.fn("FleetClaims.reportStatus")(function* (
    caller: FleetCaller,
    input: FleetClaimStatusInput,
  ) {
    const repo = yield* canonicalRepo(input.repo);
    const key = { ...input, repo };
    // The status can change the synthesized row of an unreported assignment, so
    // the write and its announcement share one lock and one transaction.
    return yield* summary
      .withPublishLock(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* requireCoordinator;
            const current = (yield* read(key))[0];
            const matches =
              current !== undefined &&
              sameEnvironment(current, caller) &&
              current.attempt === input.attempt &&
              current.fencing === input.fencing;
            if (!matches || current.state !== "running") {
              return { outcome: "stale" as const, claim: null };
            }
            // Status is the holder's per-attempt fact; expiry alone must not lose
            // a completion that raced the takeover decision, fencing does. Completed
            // and cancelled are terminal: a late report must not reopen the attempt
            // for redispatch; identical retries record, failed stays correctable.
            if (
              (current.task_status === "completed" || current.task_status === "cancelled") &&
              current.task_status !== input.status
            ) {
              return { outcome: "stale" as const, claim: null };
            }
            yield* sql`
            UPDATE node_claims SET task_status = ${input.status}, pickup_failure = ${input.pickupFailure ?? null}
            WHERE repo = ${repo} AND issue = ${input.issue} AND task_id = ${input.taskId}
              AND attempt = ${input.attempt} AND fencing = ${input.fencing} AND state = 'running'
              AND ((holder_environment = claimed_by AND claimed_by = ${caller.sessionId})
                OR (holder_environment != claimed_by AND holder_environment = ${caller.environmentId}))
          `;
            yield* summary
              .announceAssignedRow(sql, { repo, issue: input.issue, taskId: input.taskId })
              .pipe(Effect.mapError(asFleetClaimsError));
            return {
              outcome: "recorded" as const,
              claim: toClaim({ ...current, task_status: input.status }),
            };
          }),
        ),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
  });

  const confirm = Effect.fn("FleetClaims.confirm")(function* (input: FleetClaimConfirmInput) {
    const repo = yield* canonicalRepo(input.repo);
    const key = { repo, issue: input.issue, taskId: input.taskId };
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireCoordinator;
          const current = (yield* read(key))[0];
          if (current === undefined) return "missing" as const;
          return current.attempt === input.attempt && current.fencing === input.fencing
            ? ("held" as const)
            : ("mismatch" as const);
        }),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
  });

  const heartbeat = Effect.fn("FleetClaims.heartbeat")(function* (
    environmentId: string,
    input: FleetClaimHeartbeatInput,
    recordEnvironmentHeartbeat = true,
    sessionId = environmentId,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const leaseUntil = DateTime.formatIso(DateTime.makeUnsafe(now + leaseTtlMs));
    const results = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Fencing this renewal is atomic only inside the transaction; the
          // write rolls back with the refusal, so a heartbeat stops renewals
          // but never rewrites the durable row. Equal terms are not observed:
          // the sender is not the tie-break winner it reports.
          if (input.term !== undefined) {
            const stored = yield* terms
              .read(CoordinatorTerm.FLEET_TERM_KEY)
              .pipe(Effect.mapError(storageError));
            if (input.term > stored.term) {
              yield* terms
                .observe(CoordinatorTerm.FLEET_TERM_KEY, input.term, environmentId, {
                  environmentId,
                })
                .pipe(Effect.mapError(storageError));
            }
          }
          yield* requireCoordinator;
          if (recordEnvironmentHeartbeat) {
            // Rewritten on every beat: a heartbeat without accepts declares nothing.
            const acceptsJson =
              input.accepts === undefined ? null : FleetTasks.encodeAccepts(input.accepts);
            yield* sql`
              INSERT INTO fleet_environment_heartbeats (environment_id, last_seen, accepts_json)
              VALUES (${environmentId}, ${nowIso}, ${acceptsJson})
              ON CONFLICT(environment_id) DO UPDATE SET last_seen = excluded.last_seen,
                accepts_json = excluded.accepts_json
            `;
          }
          const decided: Array<FleetClaimHeartbeatItemResult> = [];
          for (const lease of input.leases) {
            const repo = yield* canonicalRepo(lease.repo).pipe(
              Effect.catchTags({
                FleetClaimsError: (error) =>
                  error.reason === "unknown-repo"
                    ? Effect.logWarning("fleet.heartbeat.unknown-repo", {
                        repo: lease.repo,
                      }).pipe(Effect.as(null))
                    : Effect.fail(error),
              }),
            );
            if (repo === null) continue;
            const item = { ...lease, repo };
            const key = { repo: item.repo, issue: item.issue, taskId: item.taskId };
            const current = (yield* read(key))[0];
            if (current === undefined) {
              decided.push(itemResult(item, "not-claimed", null));
              continue;
            }
            if (current.attempt > item.attempt) {
              decided.push(itemResult(item, "taken-over", null));
              continue;
            }
            if (current.attempt < item.attempt) {
              decided.push(itemResult(item, "not-claimed", null));
              continue;
            }
            if (!sameEnvironment(current, { environmentId, sessionId })) {
              decided.push(itemResult(item, "not-owned", null));
              continue;
            }
            if (current.fencing !== item.fencing) {
              decided.push(itemResult(item, "taken-over", null));
              continue;
            }
            if (current.state === "released") {
              decided.push(itemResult(item, "released", null));
              continue;
            }
            if (current.state !== "running") {
              decided.push(itemResult(item, "not-claimed", null));
              continue;
            }
            if (Date.parse(current.lease_until) <= now) {
              decided.push(itemResult(item, "expired", null));
              continue;
            }
            // Renewing an assignment is what picks it up, so only a machine that
            // declared the repository may: an older executor lets it expire.
            if (
              current.claimed_by === FleetTasks.REDISPATCH_HOLDER &&
              current.picked_up === 0 &&
              !FleetTasks.acceptsRepo(input.accepts, item.repo)
            ) {
              decided.push(itemResult(item, "not-owned", null));
              continue;
            }
            const extendedLeaseUntil =
              current.lease_until > leaseUntil ? current.lease_until : leaseUntil;
            const updated = yield* sql<{ readonly attempt: number }>`
              UPDATE node_claims SET lease_until = ${extendedLeaseUntil},
                renew_idempotency_key = NULL, renew_lease_until = NULL, picked_up = 1
              WHERE repo = ${item.repo} AND issue = ${item.issue} AND task_id = ${item.taskId}
                AND ((holder_environment = claimed_by AND claimed_by = ${sessionId})
                  OR (holder_environment != claimed_by AND holder_environment = ${environmentId}))
                AND attempt = ${item.attempt}
                AND fencing = ${item.fencing}
                AND state = 'running' AND lease_until > ${nowIso}
              RETURNING attempt
            `;
            if (updated.length === 0) {
              const raced = (yield* read(key))[0];
              decided.push(
                itemResult(
                  item,
                  raced !== undefined && raced.attempt > item.attempt ? "taken-over" : "expired",
                  null,
                ),
              );
              continue;
            }
            decided.push(
              itemResult(item, "renewed", toClaim({ ...current, lease_until: extendedLeaseUntil })),
            );
          }
          // Read after this beat's renewals, which already picked theirs up.
          const assignments =
            input.accepts === undefined
              ? undefined
              : yield* FleetTasks.assignmentsFor(sql, environmentId, input.accepts, nowIso);
          return { decided, assignments };
        }),
      )
      .pipe(Effect.mapError(asFleetClaimsError));
    return {
      sequence: input.sequence,
      results: results.decided,
      ...(results.assignments === undefined ? {} : { assignments: results.assignments }),
    };
  });

  return FleetClaims.of({
    claim,
    renew,
    release,
    reportStatus,
    confirm,
    heartbeat,
    requireCoordinator,
  });
});

/**
 * The claims service announces status changes through the summary, so both
 * services must be the one instance the board subscribes to: a second summary
 * would publish on a hub nobody listens to.
 */
const layerBase = Layer.effect(FleetClaims, make(FLEET_LEASE_TTL_MS)).pipe(
  Layer.provideMerge(CoordinatorTerm.layer),
);

/** Same service on the caller's ambient SqlClient: one connection per ledger. */
export const layerShared = layerBase.pipe(Layer.provideMerge(FleetSummary.layerShared()));

export const layer = layerBase.pipe(
  Layer.provide(LedgerDb.layer),
  Layer.provideMerge(FleetSummary.layer),
);

export const layerForTest = (
  filename = ":memory:",
  fleetId = "coordinator",
  leaseTtlMs = FLEET_LEASE_TTL_MS,
) =>
  Layer.effect(FleetClaims, make(leaseTtlMs)).pipe(
    Layer.provideMerge(CoordinatorTerm.layer),
    Layer.provideMerge(FleetSummary.layerShared()),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(fleetId)),
      }),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );
