import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeReads from "./nodeReads.ts";
import * as LedgerDb from "./LedgerDb.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  FLEET_SUMMARY_PROGRESS_LIMIT,
  FleetClaimHeartbeatResult,
  FleetClaimStatusResult,
  FleetClaimLeaseResult,
  type FleetClaimsError,
  type FleetPickupFailure,
  type FleetSummaryError,
  type OrchestratorMcpFailure,
  type FleetClaim,
  type FleetSummaryReportInput,
  FleetSummaryWriteResult,
  type FleetTaskStatus,
  FleetSummarySessionRun,
  phaseFromSessionRun,
  isBlockingApproval,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetSummary from "./FleetSummary.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";

const SentFields = Schema.Struct({
  title: Schema.String,
  sessionRun: FleetSummarySessionRun,
  reason: Schema.String,
  needsYou: Schema.Boolean,
  lastProgress: Schema.String,
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
});
type SentFields = typeof SentFields.Type;
const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SentFields));
const encodeSent = Schema.encodeSync(Schema.fromJsonString(SentFields));

interface RegistrationRecord {
  readonly thread_id: string;
  readonly kind: "task" | "adhoc";
  readonly coordinator: string;
  readonly repo: string | null;
  readonly issue: number | null;
  readonly task_id: string | null;
  readonly sent: string | null;
  readonly deleting: number;
  readonly attempt: number | null;
  readonly fencing: string | null;
  readonly subtask: number;
  readonly status_reported: number;
}

interface TrackedTask {
  readonly threadId: ThreadId;
  readonly kind: "task" | "adhoc";
  /** The coordinator's environment id, from the winning claim's `fleetId`. */
  readonly coordinator: EnvironmentId;
  readonly repo?: string;
  readonly issue?: number;
  readonly taskId?: string;
  /** Held-lease fencing sent back on each heartbeat renewal. */
  readonly attempt?: number;
  readonly fencing?: string;
  /** Registration carries the executor's subtask marker; pipeline roots never set it. */
  readonly subtask?: boolean;
  /** Terminal status acknowledgement persisted before the release is attempted. */
  readonly statusReported?: boolean;
  /** Last report fields acknowledged by this coordinator. */
  sent?: SentFields;
  readonly deleting?: boolean;
  readonly lost?: boolean;
  readonly deleteAdhocFirst?: boolean;
  readonly finishing?: boolean;
  readonly released?: boolean;
}

const keyFor = (threadId: string, coordinator: string) => `${threadId}\n${coordinator}`;

/** One live subtask registration; `lost` means its lease is gone and its session must stop. */
export interface SubtaskLease {
  readonly threadId: ThreadId;
  readonly coordinator: EnvironmentId;
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly attempt: number;
  readonly lost: boolean;
}

/** Reports registered local shells to their coordinators; failed sends remain pending. */
export class FleetSummaryReporter extends Context.Service<
  FleetSummaryReporter,
  {
    /** Explicitly bind a local executor thread to a winning claim and report its shell. */
    readonly trackTask: (
      threadId: ThreadId,
      claim: Pick<FleetClaim, "fleetId" | "repo" | "issue" | "taskId" | "attempt" | "fencing">,
      options?: { readonly subtask?: boolean },
    ) => Effect.Effect<void>;
    /**
     * Track like `trackTask`, but return only after the registration is durable:
     * superseded callers on the same key are released together when the final
     * landing completes. Never call it while holding the send lane (`report`,
     * `heartbeatNow`, `reportStatus`): the lane never frees and the wait deadlocks.
     */
    readonly trackTaskDurable: (
      threadId: ThreadId,
      claim: Pick<FleetClaim, "fleetId" | "repo" | "issue" | "taskId" | "attempt" | "fencing">,
      options?: { readonly subtask?: boolean },
    ) => Effect.Effect<void>;
    /**
     * Report a terminal status for a tracked task to its coordinator. The
     * outcome mirrors the coordinator's: `untracked` means this reporter knows
     * no leased registration for the thread.
     */
    readonly reportStatus: (
      threadId: ThreadId,
      coordinator: EnvironmentId,
      status: FleetTaskStatus,
      pickupFailure?: FleetPickupFailure,
    ) => Effect.Effect<
      "recorded" | "stale" | "untracked",
      FleetClaimsError | OrchestratorMcpFailure
    >;
    /** Register unleased work for one coordinator and report its current shell. */
    readonly trackAdhoc: (threadId: ThreadId, coordinator: EnvironmentId) => Effect.Effect<void>;
    /**
     * Send tombstones to every coordinator; forget a registration once acknowledged.
     * `keepRow` forgets the registration without a tombstone, for a stopped
     * subtask whose last board row must stay as it is.
     */
    readonly untrack: (
      threadId: ThreadId,
      options?: { readonly keepRow?: boolean },
    ) => Effect.Effect<void>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly heartbeatNow: () => Effect.Effect<void>;
    /**
     * Every subtask registration not yet tombstoned, read from memory. Each lost
     * flag was written to the ledger before the memory was updated, so a lease
     * seen lost here is lost after a restart too.
     */
    readonly subtaskLeases: () => Effect.Effect<ReadonlyArray<SubtaskLease>>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/ledger/FleetSummaryReporter") {}

/**
 * `idle` is the shell of a thread with no runs at all: a task thread reads it
 * between its lease registration and its first turn. `idle` with a run on record
 * is the end of work; every other status belongs to one run.
 */
const hasRun = (shell: OrchestrationV2ThreadShell) =>
  shell.status !== "idle" || shell.latestRunId !== null;

/** The one test of "finished": a done phase; a task also needs at least one run. Plain threads keep the old reading. */
const hasFinished = (shell: OrchestrationV2ThreadShell, kind: "task" | "adhoc") =>
  phaseFromSessionRun(shell.status) === "done" && (kind === "adhoc" || hasRun(shell));

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const summary = yield* FleetSummary.FleetSummary;
  const fleetClaims = yield* FleetClaims.FleetClaims;
  const coordinatorTerms = yield* CoordinatorTerm.CoordinatorTerm;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const sql = yield* SqlClient.SqlClient;
  const scheduler = yield* Scheduler.Scheduler;
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const applicationEvents = yield* Effect.serviceOption(
    OrchestrationEventStore.OrchestrationEventStore,
  );
  const projectEnrichment = yield* Effect.serviceOption(
    ProjectEnrichmentService.ProjectEnrichmentService,
  );
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  yield* NodeReads.migrate;
  const selfId = yield* identity.getEnvironmentId;
  const rows = yield* sql<RegistrationRecord>`
    SELECT thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing, subtask, status_reported
    FROM fleet_summary_registrations
  `;
  const tracked = yield* Ref.make(
    new Map<string, TrackedTask>(
      rows.map((row) => [
        keyFor(row.thread_id, row.coordinator),
        {
          threadId: row.thread_id as ThreadId,
          kind: row.kind,
          coordinator: EnvironmentId.make(row.coordinator),
          ...(row.repo === null ? {} : { repo: row.repo }),
          ...(row.issue === null ? {} : { issue: row.issue }),
          ...(row.task_id === null ? {} : { taskId: row.task_id }),
          ...(row.attempt === null ? {} : { attempt: row.attempt }),
          ...(row.fencing === null ? {} : { fencing: row.fencing }),
          ...(row.sent === null ? {} : { sent: decodeSent(row.sent) }),
          ...(row.subtask === 1 ? { subtask: true } : {}),
          deleting: row.deleting === 1,
          lost: row.deleting === 2 || row.deleting === 7,
          deleteAdhocFirst: row.deleting === 3,
          // 4-7 persist the nonrenewable completion transition: its release
          // acknowledgement, the terminal status report, or the coordinator's
          // refusal of one. A finishing entry marked lost is the refusal and
          // stays inert.
          finishing: row.deleting >= 4,
          released: row.deleting === 5,
          statusReported: row.deleting === 6 || row.status_reported === 1,
        },
      ]),
    ),
  );
  const encodeDeleting = (entry: TrackedTask) =>
    entry.deleting
      ? 1
      : entry.deleteAdhocFirst
        ? 3
        : entry.released
          ? 5
          : entry.finishing && entry.lost
            ? 7
            : entry.lost
              ? 2
              : entry.finishing && entry.statusReported
                ? 6
                : entry.finishing
                  ? 4
                  : 0;
  const persist = (entry: TrackedTask) =>
    sql`
    INSERT INTO fleet_summary_registrations (thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing, subtask, status_reported)
    VALUES (${entry.threadId}, ${entry.kind}, ${entry.coordinator}, ${entry.repo ?? null},
      ${entry.issue ?? null}, ${entry.taskId ?? null}, ${entry.sent === undefined ? null : encodeSent(entry.sent)},
      ${encodeDeleting(entry)}, ${entry.attempt ?? null}, ${entry.fencing ?? null},
      ${entry.subtask === true ? 1 : 0}, ${entry.statusReported === true ? 1 : 0})
    ON CONFLICT(thread_id, coordinator) DO UPDATE SET kind = excluded.kind, coordinator = excluded.coordinator,
      repo = excluded.repo, issue = excluded.issue, task_id = excluded.task_id,
      sent = excluded.sent, deleting = excluded.deleting,
      attempt = excluded.attempt, fencing = excluded.fencing,
      subtask = excluded.subtask, status_reported = excluded.status_reported
  `.pipe(Effect.orDie);
  const pendingTracks = new Map<string, { version: symbol; kind: "task" | "adhoc" }>();
  // One Deferred per key; every durable caller waits on it, so a superseded
  // caller is released by the landing of whatever version registers last.
  const durableWaiters = new Map<string, Deferred.Deferred<void>>();
  const sendLane = yield* Semaphore.make(1);
  const reporterScope = yield* Scope.Scope;
  const deadlines = new Map<string, { readonly entry: TrackedTask; readonly at: number }>();

  const scheduleDeadline = Effect.fn("FleetSummaryReporter.scheduleDeadline")(function* (
    entry: TrackedTask,
    at: number,
  ) {
    if (entry.subtask !== true) return;
    const key = keyFor(entry.threadId, entry.coordinator);
    const deadline = { entry, at };
    deadlines.set(key, deadline);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Math.max(0, at - now));
      if (deadlines.get(key) !== deadline) return;
      const current = (yield* Ref.get(tracked)).get(key);
      if (
        current === undefined ||
        current.subtask !== true ||
        current.deleting ||
        current.lost ||
        current.finishing ||
        current.attempt !== entry.attempt ||
        current.fencing !== entry.fencing ||
        current.repo !== entry.repo ||
        current.issue !== entry.issue ||
        current.taskId !== entry.taskId
      )
        return;
      const updated = yield* sql`UPDATE fleet_summary_registrations SET deleting = 2
        WHERE thread_id = ${entry.threadId} AND coordinator = ${entry.coordinator}
          AND subtask = 1 AND deleting = 0 AND attempt IS ${entry.attempt ?? null}
          AND fencing IS ${entry.fencing ?? null} AND repo IS ${entry.repo ?? null}
          AND issue IS ${entry.issue ?? null} AND task_id IS ${entry.taskId ?? null}
        RETURNING thread_id`.pipe(Effect.orDie);
      if (updated.length === 0) return;
      yield* Ref.update(tracked, (items) => {
        const latest = items.get(key);
        return latest !== undefined &&
          latest.subtask === true &&
          !latest.deleting &&
          !latest.finishing &&
          !latest.lost &&
          latest.repo === entry.repo &&
          latest.issue === entry.issue &&
          latest.taskId === entry.taskId &&
          latest.attempt === entry.attempt &&
          latest.fencing === entry.fencing
          ? new Map(items).set(key, { ...latest, lost: true })
          : items;
      });
      deadlines.delete(key);
    }).pipe(Effect.forkIn(reporterScope));
  });

  // Terminal status the executor reports for a session that will not resume:
  // what the run ended as, mapped onto the coordinator's per-attempt states.
  const terminalStatusOf = (status: FleetSummarySessionRun): FleetTaskStatus =>
    status === "failed"
      ? "failed"
      : status === "interrupted" || status === "cancelled" || status === "rolled_back"
        ? "interrupted"
        : "completed";

  const sendTaskStatus = (
    entry: TrackedTask,
    status: FleetTaskStatus,
    pickupFailure?: FleetPickupFailure,
  ) => {
    const input = {
      repo: entry.repo!,
      issue: entry.issue!,
      taskId: entry.taskId!,
      attempt: entry.attempt!,
      fencing: entry.fencing!,
      status,
      ...(pickupFailure === undefined ? {} : { pickupFailure }),
    };
    const send: Effect.Effect<FleetClaimStatusResult, FleetClaimsError | OrchestratorMcpFailure> =
      entry.coordinator === selfId
        ? fleetClaims.reportStatus({ sessionId: selfId, environmentId: selfId }, input)
        : peers.call({
            environmentId: entry.coordinator,
            tool: "fleet_report_status",
            arguments: input,
            limits: { runtimeMode: "auto", interactionMode: "default" },
            success: FleetClaimStatusResult,
          });
    return send;
  };

  const markLost = Effect.fnUntraced(function* (key: string, entry: TrackedTask) {
    const lost = { ...entry, lost: true };
    yield* persist(lost);
    yield* Ref.update(tracked, (current) => new Map(current).set(key, lost));
  });

  const resolveCommit = Effect.fn("FleetSummaryReporter.resolveCommit")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    if (Option.isNone(git)) return undefined;
    let cwd = shell.worktreePath?.trim() || undefined;
    if (cwd === undefined && Option.isSome(projects)) {
      const project = yield* projects.value
        .getById(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      cwd = Option.getOrUndefined(project)?.workspaceRoot?.trim() || undefined;
    }
    if (cwd === undefined) return undefined;
    const resolved = yield* git.value
      .resolveCommit({ cwd, revision: "HEAD" })
      .pipe(Effect.orElseSucceed(() => undefined));
    const commitSha = resolved?.commitSha.trim();
    return commitSha && commitSha.length > 0 ? commitSha.slice(0, 64) : undefined;
  });

  const reportFields = Effect.fn("FleetSummaryReporter.reportFields")(function* (
    shell: OrchestrationV2ThreadShell,
    kind: TrackedTask["kind"],
  ): Effect.fn.Return<SentFields> {
    const branch = shell.branch?.trim().slice(0, 200);
    const commit = yield* resolveCommit(shell);
    return {
      title: shell.title.slice(0, 200),
      // A task thread with no run yet reads `idle`, which the board maps to done.
      sessionRun: kind === "task" && !hasRun(shell) ? "preparing" : shell.status,
      reason: (shell.pendingRuntimeRequest !== null
        ? `waiting:${shell.pendingRuntimeRequest.kind}`
        : (shell.lastError ?? "")
      ).slice(0, 200),
      needsYou:
        shell.pendingRuntimeRequest !== null &&
        isBlockingApproval(shell.pendingRuntimeRequest.kind, shell.pendingRuntimeRequest.blocking),
      lastProgress: (shell.latestVisibleMessage?.text ?? "").slice(0, FLEET_SUMMARY_PROGRESS_LIMIT),
      ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
      ...(commit === undefined ? {} : { commit }),
    };
  });

  const sameFields = (a: SentFields | undefined, b: SentFields) =>
    a !== undefined &&
    a.title === b.title &&
    a.sessionRun === b.sessionRun &&
    a.reason === b.reason &&
    a.needsYou === b.needsYou &&
    a.lastProgress === b.lastProgress &&
    a.branch === b.branch &&
    a.commit === b.commit;

  // Remote identity is read from git, not stored on the project record. Cache it by
  // id and updatedAt, and expire it: a remote can change without the record changing.
  const declaredRepoCache = new Map<
    string,
    {
      readonly updatedAt: string;
      readonly workspaceRoot: string;
      readonly repo: string | undefined;
      readonly expiresAt: number;
    }
  >();
  const RESOLVED_REPO_TTL_MILLIS = 10 * 60 * 1000;
  const UNRESOLVED_REPO_TTL_MILLIS = 60 * 1000;

  // Heartbeats declare the repositories local projects resolve to. A project
  // without owner/name cannot match the coordinator's claim rows, so it declares
  // nothing; a failed scan declares nothing more than what it had read.
  const declaredRepos = Effect.fn("FleetSummaryReporter.declaredRepos")(function* () {
    if (Option.isNone(projects)) return [];
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const cached = (project: Project) => {
      const entry = declaredRepoCache.get(project.id);
      return entry !== undefined &&
        entry.updatedAt === project.updatedAt &&
        entry.workspaceRoot === project.workspaceRoot &&
        entry.expiresAt > now
        ? entry
        : undefined;
    };
    const repos = new Set<string>();
    const seen = new Set<string>();
    let complete = true;
    let cursor = 0;
    for (;;) {
      const page = yield* projects.value
        .listPage({
          cursor,
          limit: 50,
          resolveIdentity: (project) => cached(project) === undefined,
        })
        .pipe(
          Effect.catch((error) => {
            complete = false;
            return Effect.logWarning("fleet heartbeat project scan failed", { error }).pipe(
              Effect.as({ projects: [] as const, nextCursor: null }),
            );
          }),
        );
      for (const project of page.projects) {
        seen.add(project.id);
        let entry = cached(project);
        if (entry === undefined) {
          const identity = project.repositoryIdentity;
          const repo =
            identity?.owner === undefined || identity.name === undefined
              ? undefined
              : `${identity.owner}/${identity.name}`;
          entry = {
            updatedAt: project.updatedAt,
            workspaceRoot: project.workspaceRoot,
            repo,
            expiresAt:
              now + (repo === undefined ? UNRESOLVED_REPO_TTL_MILLIS : RESOLVED_REPO_TTL_MILLIS),
          };
          declaredRepoCache.set(project.id, entry);
        }
        if (entry.repo !== undefined) repos.add(entry.repo);
      }
      if (page.nextCursor === null) {
        if (complete) {
          for (const id of declaredRepoCache.keys()) {
            if (!seen.has(id)) declaredRepoCache.delete(id);
          }
        }
        return [...repos];
      }
      cursor = page.nextCursor;
    }
  });

  // The set the coordinator last heard. A project event or an identity
  // resolution that changes it triggers a heartbeat right away instead of
  // waiting for the 30 second round; identical recomputations do nothing.
  const lastDeclaredAccepts = yield* Ref.make<ReadonlyArray<string> | undefined>(undefined);
  const acceptsLane = yield* Semaphore.make(1);

  // Self-coordination writes this environment's own summary; remote ones go over the link.
  const sendReport = (entry: TrackedTask, input: FleetSummaryReportInput) => {
    const send: Effect.Effect<FleetSummaryWriteResult, FleetSummaryError | OrchestratorMcpFailure> =
      entry.coordinator === selfId
        ? summary.report(selfId, input)
        : peers.call({
            environmentId: entry.coordinator,
            tool: "fleet_summary_report",
            arguments: input,
            limits: { runtimeMode: "auto", interactionMode: "default" },
            success: FleetSummaryWriteResult,
          });
    return send.pipe(
      Effect.as("sent" as const),
      Effect.catch((error) => {
        if (
          input.type === "upsert-task" &&
          (error._tag === "FleetSummaryError"
            ? error.reason === "lease-required"
            : error.code === "invalid_request" && error.message === "fleet-summary:lease-required")
        ) {
          return Effect.succeed("lost" as const);
        }
        return Effect.logWarning("fleet summary report failed", {
          threadId: entry.threadId,
          coordinator: entry.coordinator,
          code: error._tag === "FleetSummaryError" ? error.reason : error.code,
        }).pipe(Effect.as("failed" as const));
      }),
    );
  };

  // Callers hold the lane through reading, sending, and acknowledging a row.
  const report = Effect.fn("FleetSummaryReporter.report")(function* (
    key: string,
  ): Effect.fn.Return<void> {
    const entry = (yield* Ref.get(tracked)).get(key);
    if (entry === undefined) return;
    if (entry.deleteAdhocFirst) {
      if ((yield* sendReport(entry, { type: "delete-adhoc", threadId: entry.threadId })) !== "sent")
        return;
      const next = { ...entry, deleteAdhocFirst: false };
      yield* persist(next);
      yield* Ref.update(tracked, (current) => new Map(current).set(key, next));
      yield* sendLane
        .withPermits(1)(Effect.suspend(() => report(key)))
        .pipe(Effect.forkDetach);
      return;
    }
    if (entry.deleting) {
      const input: FleetSummaryReportInput =
        entry.kind === "task"
          ? {
              type: "delete-task",
              repo: entry.repo!,
              issue: entry.issue!,
              taskId: entry.taskId!,
              threadId: entry.threadId,
            }
          : { type: "delete-adhoc", threadId: entry.threadId };
      if ((yield* sendReport(entry, input)) === "sent") {
        yield* sql`DELETE FROM fleet_summary_registrations WHERE thread_id = ${entry.threadId} AND coordinator = ${entry.coordinator}`.pipe(
          Effect.orDie,
        );
        yield* Ref.update(tracked, (current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }
      return;
    }
    const shell = yield* projections.getThreadShell(entry.threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("fleet summary shell read failed", {
          threadId: entry.threadId,
          error,
        }).pipe(Effect.as(null)),
      ),
    );
    if (shell === null) return;
    const finished = hasFinished(shell, entry.kind);
    if ((entry.lost || entry.finishing) && !finished) return;
    if (entry.kind === "adhoc" && phaseFromSessionRun(shell.status) === "done") {
      const pending = { ...entry, deleting: true };
      yield* persist(pending);
      yield* Ref.update(tracked, (current) => new Map(current).set(key, pending));
      if (
        (yield* sendReport(pending, { type: "delete-adhoc", threadId: entry.threadId })) === "sent"
      ) {
        yield* sql`DELETE FROM fleet_summary_registrations WHERE thread_id = ${entry.threadId} AND coordinator = ${entry.coordinator}`.pipe(
          Effect.orDie,
        );
        yield* Ref.update(tracked, (current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }
      return;
    }
    if (entry.kind === "task" && finished && !entry.released) {
      const finishing = entry.finishing
        ? entry
        : { ...entry, finishing: true, lost: entry.subtask === true && entry.lost === true };
      if (finishing !== entry) {
        yield* persist(finishing);
        yield* Ref.update(tracked, (current) => new Map(current).set(key, finishing));
      }
      // A subtask reports its terminal status before the lease is released; a
      // stale refusal means a newer attempt owns the row, so the lease stays.
      // The lost finishing entry is that refusal and must not retry either.
      if (finishing.subtask && finishing.lost) return;
      let releasable = finishing;
      if (finishing.subtask === true && finishing.statusReported !== true) {
        const reported: Option.Option<FleetClaimStatusResult> = yield* sendTaskStatus(
          finishing,
          terminalStatusOf(shell.status),
        ).pipe(
          Effect.asSome,
          Effect.catch((error) =>
            Effect.logWarning("fleet task status report failed", {
              threadId: finishing.threadId,
              error,
            }).pipe(Effect.as(Option.none())),
          ),
        );
        if (Option.isNone(reported)) return;
        if (reported.value.outcome === "stale") {
          yield* markLost(key, finishing);
          return;
        }
        releasable = { ...finishing, statusReported: true };
        yield* persist(releasable);
        yield* Ref.update(tracked, (current) => new Map(current).set(key, releasable));
      }
      if (
        releasable.repo === undefined ||
        releasable.issue === undefined ||
        releasable.taskId === undefined ||
        releasable.attempt === undefined ||
        releasable.fencing === undefined
      )
        return;
      const input = {
        repo: releasable.repo,
        issue: releasable.issue,
        taskId: releasable.taskId,
        attempt: releasable.attempt,
        fencing: releasable.fencing,
        idempotencyKey: `summary-release:${releasable.threadId}:${releasable.attempt}:${releasable.fencing}`,
      };
      const release: Effect.Effect<
        FleetClaimLeaseResult,
        FleetClaimsError | OrchestratorMcpFailure
      > =
        releasable.coordinator === selfId
          ? fleetClaims.release({ sessionId: selfId, environmentId: selfId }, input)
          : peers.call({
              environmentId: releasable.coordinator,
              tool: "fleet_release",
              arguments: input,
              limits: { runtimeMode: "auto", interactionMode: "default" },
              success: FleetClaimLeaseResult,
            });
      const result = yield* release.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("fleet task release failed", {
            threadId: releasable.threadId,
            error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!result) return;
      const released = { ...releasable, released: true };
      yield* persist(released);
      yield* Ref.update(tracked, (current) => new Map(current).set(key, released));
      yield* report(key);
      return;
    }
    const fields = yield* reportFields(shell, entry.kind);
    if (sameFields(entry.sent, fields)) return;
    const input: FleetSummaryReportInput =
      entry.kind === "task"
        ? {
            type: "upsert-task",
            repo: entry.repo!,
            issue: entry.issue!,
            taskId: entry.taskId!,
            threadId: entry.threadId,
            ...(entry.attempt === undefined ? {} : { attempt: entry.attempt }),
            ...(entry.fencing === undefined ? {} : { fencing: entry.fencing }),
            ...fields,
          }
        : { type: "upsert-adhoc", threadId: entry.threadId, ...fields };
    const result = yield* sendReport(entry, input);
    if (result === "lost") {
      const lost = { ...entry, lost: true };
      if (entry.lost) return;
      yield* persist(lost);
      yield* Ref.update(tracked, (current) => new Map(current).set(key, lost));
    } else if (result === "sent") {
      yield* sql`UPDATE fleet_summary_registrations SET sent = ${encodeSent(fields)}
        WHERE thread_id = ${entry.threadId} AND coordinator = ${entry.coordinator}
          AND kind = ${entry.kind} AND repo IS ${entry.repo ?? null}
          AND issue IS ${entry.issue ?? null} AND task_id IS ${entry.taskId ?? null}
          AND attempt IS ${entry.attempt ?? null} AND fencing IS ${entry.fencing ?? null}
          AND deleting IN (0, 2, 5)`.pipe(Effect.orDie);
      const sentEntry = entry;
      yield* Ref.update(tracked, (current) => {
        const latest = current.get(key);
        if (latest === undefined || latest !== sentEntry) return current;
        return new Map(current).set(key, { ...latest, sent: fields });
      });
    }
  });

  const untrack: FleetSummaryReporter["Service"]["untrack"] = (threadId, options) =>
    Effect.suspend(() => {
      // A pending registration this deletes can never land, so its durable
      // waiters would hang forever; cancel them instead.
      const cancelled: Array<Deferred.Deferred<void>> = [];
      for (const key of pendingTracks.keys())
        if (key.startsWith(`${threadId}\n`)) {
          pendingTracks.delete(key);
          const waiter = durableWaiters.get(key);
          if (waiter !== undefined) {
            durableWaiters.delete(key);
            cancelled.push(waiter);
          }
        }
      const interruptWaiters = Effect.forEach(cancelled, (waiter) => Deferred.interrupt(waiter), {
        discard: true,
      });
      return Effect.andThen(
        interruptWaiters,
        sendLane.withPermits(1)(
          Effect.gen(function* () {
            for (const [key, entry] of yield* Ref.get(tracked)) {
              if (entry.threadId !== threadId) continue;
              if (options?.keepRow === true) {
                yield* sql`DELETE FROM fleet_summary_registrations WHERE thread_id = ${entry.threadId} AND coordinator = ${entry.coordinator}`.pipe(
                  Effect.orDie,
                );
                yield* Ref.update(tracked, (current) => {
                  const next = new Map(current);
                  next.delete(key);
                  return next;
                });
                continue;
              }
              const pending = { ...entry, deleting: true, lost: false };
              yield* persist(pending);
              yield* Ref.update(tracked, (current) => new Map(current).set(key, pending));
              yield* report(key);
            }
          }),
        ),
      );
    });

  const handle = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      // A trashed thread leaves the board right away. Restoring it re-registers through the
      // local session sweep, so only the remote tombstone is sent here.
      if (
        event.type === "thread.archived" ||
        event.type === "thread.deleted" ||
        event.type === "thread.purged"
      ) {
        yield* untrack(event.threadId);
      } else {
        yield* sendLane.withPermits(1)(
          Effect.gen(function* () {
            for (const key of (yield* Ref.get(tracked)).keys()) {
              if (key.startsWith(`${event.threadId}\n`)) yield* report(key);
            }
          }),
        );
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("fleet summary report event failed", {
            eventType: event.type,
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const track = (threadId: ThreadId, entry: Omit<TrackedTask, "sent" | "threadId">) =>
    Effect.suspend(() => {
      const trackKey = keyFor(threadId, entry.coordinator);
      const version = Symbol();
      if (
        entry.kind === "adhoc" &&
        (pendingTracks.get(trackKey)?.kind === "task" ||
          (entry.coordinator === selfId &&
            [...pendingTracks.entries()].some(
              ([key, pending]) => key.startsWith(`${threadId}\n`) && pending.kind === "task",
            )))
      )
        return Effect.void;
      pendingTracks.set(trackKey, { version, kind: entry.kind });
      return sendLane
        .withPermits(1)(
          Effect.gen(function* () {
            if (pendingTracks.get(trackKey)?.version !== version) return;
            pendingTracks.delete(trackKey);
            if (
              entry.kind === "adhoc" &&
              entry.coordinator === selfId &&
              [...pendingTracks.entries()].some(
                ([pendingKey, pending]) =>
                  pendingKey.startsWith(`${threadId}\n`) && pending.kind === "task",
              )
            )
              return;
            const key = keyFor(threadId, entry.coordinator);
            const current = yield* Ref.get(tracked);
            const previous = current.get(key);
            if (
              entry.kind === "adhoc" &&
              (previous?.kind === "task" ||
                (entry.coordinator === selfId &&
                  [...current.values()].some(
                    (item) => item.threadId === threadId && item.kind === "task" && !item.deleting,
                  )))
            )
              return;
            const next: TrackedTask =
              previous?.kind === entry.kind &&
              previous.repo === entry.repo &&
              previous.issue === entry.issue &&
              previous.taskId === entry.taskId &&
              previous.attempt === entry.attempt &&
              previous.fencing === entry.fencing &&
              previous.subtask === entry.subtask &&
              !previous.deleting
                ? previous
                : { ...entry, threadId, deleteAdhocFirst: previous?.kind === "adhoc" };
            const landed = yield* Effect.exit(
              Effect.asVoid(
                Effect.gen(function* () {
                  if (next !== previous) {
                    yield* persist(next);
                    yield* Ref.update(tracked, (items) => new Map(items).set(key, next));
                  }
                }),
              ),
            );
            const waiter = durableWaiters.get(key);
            if (waiter !== undefined && !pendingTracks.has(key)) {
              durableWaiters.delete(key);
              yield* Deferred.done(waiter, landed);
            }
            yield* landed;
            if (entry.kind === "task" && entry.coordinator !== selfId) {
              const localKey = keyFor(threadId, selfId);
              const local = (yield* Ref.get(tracked)).get(localKey);
              if (local?.kind === "adhoc") {
                const deleting = { ...local, deleting: true };
                if (!local.deleting) {
                  yield* persist(deleting);
                  yield* Ref.update(tracked, (items) => new Map(items).set(localKey, deleting));
                }
                yield* report(localKey);
              }
            }
            yield* sendLane.withPermits(1)(report(key)).pipe(Effect.forkDetach);
          }),
        )
        .pipe(Effect.forkDetach, Effect.asVoid);
    });

  const trackTask: FleetSummaryReporter["Service"]["trackTask"] = (threadId, claim, options) =>
    track(threadId, {
      kind: "task",
      coordinator: EnvironmentId.make(claim.fleetId),
      repo: claim.repo,
      issue: claim.issue,
      taskId: claim.taskId,
      attempt: claim.attempt,
      fencing: claim.fencing,
      ...(options?.subtask === true ? { subtask: true } : {}),
    });

  const trackAdhoc: FleetSummaryReporter["Service"]["trackAdhoc"] = (threadId, coordinator) =>
    track(threadId, { kind: "adhoc", coordinator });

  const trackTaskDurable: FleetSummaryReporter["Service"]["trackTaskDurable"] = Effect.fn(
    "FleetSummaryReporter.trackTaskDurable",
  )(function* (
    threadId: ThreadId,
    claim: Pick<FleetClaim, "fleetId" | "repo" | "issue" | "taskId" | "attempt" | "fencing">,
    options?: { readonly subtask?: boolean },
  ) {
    const entry = {
      kind: "task" as const,
      coordinator: EnvironmentId.make(claim.fleetId),
      repo: claim.repo,
      issue: claim.issue,
      taskId: claim.taskId,
      attempt: claim.attempt,
      fencing: claim.fencing,
      ...(options?.subtask === true ? { subtask: true as const } : {}),
    };
    // Registration happens in the forked track fiber; this fiber only waits.
    const waiter = yield* Effect.sync(() => {
      const trackKey = keyFor(threadId, entry.coordinator);
      const existing = durableWaiters.get(trackKey);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      durableWaiters.set(trackKey, created);
      return created;
    });
    yield* track(threadId, entry);
    yield* Deferred.await(waiter);
  });

  const reportStatus: FleetSummaryReporter["Service"]["reportStatus"] = Effect.fn(
    "FleetSummaryReporter.reportStatus",
  )((threadId, coordinator, status, pickupFailure) =>
    sendLane.withPermits(1)(
      Effect.gen(function* () {
        const key = keyFor(threadId, coordinator);
        const entry = (yield* Ref.get(tracked)).get(key);
        if (
          entry === undefined ||
          entry.kind !== "task" ||
          entry.repo === undefined ||
          entry.issue === undefined ||
          entry.taskId === undefined ||
          entry.attempt === undefined ||
          entry.fencing === undefined
        )
          return "untracked" as const;
        const result = yield* sendTaskStatus(entry, status, pickupFailure);
        if (result.outcome === "stale" && entry.lost !== true) yield* markLost(key, entry);
        return result.outcome;
      }),
    ),
  );

  // Local threads register with their own environment. Remote registrations
  // are explicit, so unrelated links do not receive thread metadata.
  const registerLocalSessions = Effect.gen(function* () {
    const active = yield* projections
      .listActiveShellIndex()
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("fleet summary session sweep failed", { error }).pipe(Effect.as(null)),
        ),
      );
    if (active === null) return;

    const live = new Set(active.filter((thread) => thread.mayBeLive).map((thread) => thread.id));
    yield* sendLane.withPermits(1)(
      Effect.gen(function* () {
        for (const [key, entry] of yield* Ref.get(tracked)) {
          if (entry.kind !== "adhoc" || entry.coordinator !== selfId) continue;
          const taskExists = [...(yield* Ref.get(tracked)).values()].some(
            (item) => item.threadId === entry.threadId && item.kind === "task" && !item.deleting,
          );
          if (!taskExists && live.has(entry.threadId)) continue;
          if (!entry.deleting) {
            const pending = { ...entry, deleting: true };
            yield* persist(pending);
            yield* Ref.update(tracked, (items) => new Map(items).set(key, pending));
          }
          yield* report(key);
        }
      }),
    );
    for (const thread of active) {
      if (!thread.mayBeLive) continue;
      if (
        [...(yield* Ref.get(tracked)).values()].some(
          (entry) =>
            entry.threadId === thread.id && (entry.kind === "task" || entry.coordinator === selfId),
        )
      )
        continue;
      if (
        [...pendingTracks.entries()].some(
          ([key, pending]) => key.startsWith(`${thread.id}\n`) && pending.kind === "task",
        )
      )
        continue;
      const shell = yield* projections.getThreadShell(thread.id).pipe(
        Effect.catch((error) =>
          Effect.logWarning("fleet summary shell read failed", {
            threadId: thread.id,
            error,
          }).pipe(Effect.as(null)),
        ),
      );
      if (shell === null || phaseFromSessionRun(shell.status) === "done") continue;
      yield* trackAdhoc(thread.id, selfId);
    }
  });

  const subtaskLeases: FleetSummaryReporter["Service"]["subtaskLeases"] = () =>
    Effect.map(Ref.get(tracked), (items) =>
      [...items.values()].flatMap((entry) =>
        entry.subtask === true &&
        !entry.deleting &&
        entry.repo !== undefined &&
        entry.issue !== undefined &&
        entry.taskId !== undefined &&
        entry.attempt !== undefined
          ? [
              {
                threadId: entry.threadId,
                coordinator: entry.coordinator,
                repo: entry.repo,
                issue: entry.issue,
                taskId: entry.taskId,
                attempt: entry.attempt,
                lost: entry.lost === true,
              },
            ]
          : [],
      ),
    );

  let sequence = 0;
  const heartbeatNow = () =>
    sendLane.withPermits(1)(
      Effect.gen(function* () {
        const entries = [...(yield* Ref.get(tracked)).values()];
        const coordinators = new Map<EnvironmentId, Array<TrackedTask>>();
        for (const entry of entries) {
          if (entry.deleting === true || entry.lost === true || entry.finishing === true) continue;
          const list = coordinators.get(entry.coordinator) ?? [];
          list.push(entry);
          coordinators.set(entry.coordinator, list);
        }
        sequence += 1;
        // Read once per round: the newest term this machine knows rides every
        // heartbeat so the coordinator can refuse renewals it lost the term for.
        const termSnapshot = yield* coordinatorTerms.read(CoordinatorTerm.FLEET_TERM_KEY).pipe(
          // A term-read failure must not stop renewals: the coordinator still
          // fences its own writes, and an older client never carried a term.
          Effect.catch((error) =>
            Effect.logWarning("fleet heartbeat term read failed", {
              message: error.message,
            }).pipe(Effect.as(undefined)),
          ),
        );
        const term = termSnapshot?.term;
        // The fleet coordinator gets a heartbeat even with nothing tracked:
        // the accepts declaration is the only way it can hand this machine
        // a subtask. Term 0 has no coordinator yet, so nobody is told.
        if (
          termSnapshot !== undefined &&
          termSnapshot.term > 0 &&
          termSnapshot.coordinatorId !== null &&
          !coordinators.has(EnvironmentId.make(termSnapshot.coordinatorId))
        ) {
          coordinators.set(EnvironmentId.make(termSnapshot.coordinatorId), []);
        }
        const accepts = {
          repos: coordinators.size === 0 ? [] : yield* declaredRepos(),
        };
        if (coordinators.size > 0) yield* Ref.set(lastDeclaredAccepts, accepts.repos);
        yield* Effect.forEach(
          coordinators,
          ([environmentId, tasks]) => {
            const leases = tasks.flatMap((entry) =>
              entry.repo !== undefined &&
              entry.issue !== undefined &&
              entry.taskId !== undefined &&
              entry.attempt !== undefined &&
              entry.fencing !== undefined
                ? [
                    {
                      repo: entry.repo,
                      issue: entry.issue,
                      taskId: entry.taskId,
                      attempt: entry.attempt,
                      fencing: entry.fencing,
                    },
                  ]
                : [],
            );
            const input = {
              sequence,
              leases,
              accepts,
              ...(term === undefined ? {} : { term }),
            };
            const send: Effect.Effect<
              FleetClaimHeartbeatResult,
              FleetClaimsError | OrchestratorMcpFailure
            > =
              environmentId === selfId
                ? fleetClaims.heartbeat(selfId, input)
                : peers.call({
                    environmentId,
                    tool: "fleet_heartbeat",
                    arguments: input,
                    limits: { runtimeMode: "auto", interactionMode: "default" },
                    success: FleetClaimHeartbeatResult,
                  });
            return Effect.gen(function* () {
              const sentAt = DateTime.toEpochMillis(yield* DateTime.now);
              for (const entry of tasks) {
                const key = keyFor(entry.threadId, entry.coordinator);
                const old = deadlines.get(key);
                if (
                  entry.subtask &&
                  (old === undefined ||
                    old.entry.repo !== entry.repo ||
                    old.entry.issue !== entry.issue ||
                    old.entry.taskId !== entry.taskId ||
                    old.entry.attempt !== entry.attempt ||
                    old.entry.fencing !== entry.fencing)
                )
                  yield* scheduleDeadline(entry, sentAt + 80_000);
              }
              yield* send.pipe(
                Effect.timeout("20 seconds"),
                Effect.tap((result) =>
                  Effect.gen(function* () {
                    for (const assignment of result.assignments ?? []) {
                      yield* FleetTaskPickups.record(sql, environmentId, assignment).pipe(
                        // A record failure stays pending: the same assignment
                        // rides the next receipt while this lease is live.
                        Effect.catch((error) =>
                          Effect.logWarning("fleet pickup record failed", {
                            environmentId,
                            repo: assignment.repo,
                            issue: assignment.issue,
                            taskId: assignment.taskId,
                            error,
                          }),
                        ),
                      );
                    }
                    yield* Effect.forEach(
                      result.results,
                      (item) => {
                        if (item.outcome === "renewed") {
                          const entry = tasks.find(
                            (task) =>
                              task.repo === item.repo &&
                              task.issue === item.issue &&
                              task.taskId === item.taskId &&
                              task.attempt === item.attempt,
                          );
                          if (entry === undefined || entry.subtask !== true) return Effect.void;
                          return Effect.gen(function* () {
                            const key = keyFor(entry.threadId, entry.coordinator);
                            const current = (yield* Ref.get(tracked)).get(key);
                            if (
                              current !== undefined &&
                              !current.lost &&
                              !current.deleting &&
                              !current.finishing &&
                              current.attempt === entry.attempt &&
                              current.fencing === entry.fencing
                            )
                              yield* scheduleDeadline(current, sentAt + 80_000);
                          });
                        }
                        const entry = tasks.find(
                          (task) =>
                            task.repo === item.repo &&
                            task.issue === item.issue &&
                            task.taskId === item.taskId &&
                            task.attempt === item.attempt,
                        );
                        if (entry === undefined) return Effect.void;
                        return Effect.gen(function* () {
                          const key = keyFor(entry.threadId, entry.coordinator);
                          if (pendingTracks.has(key)) return;
                          const current = (yield* Ref.get(tracked)).get(key);
                          if (
                            current === undefined ||
                            current.deleting ||
                            current.lost ||
                            current.finishing ||
                            current.kind !== entry.kind ||
                            current.repo !== entry.repo ||
                            current.issue !== entry.issue ||
                            current.taskId !== entry.taskId ||
                            current.attempt !== entry.attempt ||
                            current.fencing !== entry.fencing
                          )
                            return;
                          const lost = { ...current, lost: true };
                          yield* persist(lost);
                          yield* Ref.update(tracked, (items) => new Map(items).set(key, lost));
                        });
                      },
                      { discard: true },
                    );
                  }),
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (
                      (error._tag === "FleetClaimsError" && error.reason === "not-coordinator") ||
                      (error._tag === "OrchestratorMcpFailure" &&
                        error.code === "orchestration_error" &&
                        error.message.startsWith("fleet-claims:not-coordinator "))
                    ) {
                      // A coordinator change clears the deadline, so the next request starts its
                      // own 80 seconds: the session keeps running while the term may still come back.
                      for (const entry of tasks)
                        deadlines.delete(keyFor(entry.threadId, entry.coordinator));
                    }
                    yield* Effect.logWarning("fleet heartbeat failed", {
                      environmentId,
                      code:
                        error._tag === "FleetClaimsError"
                          ? error.reason
                          : error._tag === "OrchestratorMcpFailure"
                            ? error.code
                            : "timeout",
                    });
                  }),
                ),
              );
            });
          },
          { discard: true, concurrency: "unbounded" },
        );
      }),
    );

  const checkAccepts = Effect.fn("FleetSummaryReporter.checkAccepts")(function* (
    enrichmentRoot?: string,
  ) {
    if (enrichmentRoot !== undefined) {
      // The reporter cache outlives a resolution by minutes; the project that
      // just resolved must be read fresh or the change is invisible here.
      for (const [id, entry] of declaredRepoCache) {
        if (entry.workspaceRoot === enrichmentRoot) declaredRepoCache.delete(id);
      }
    }
    yield* acceptsLane.withPermits(1)(
      Effect.gen(function* () {
        const termSnapshot = yield* coordinatorTerms
          .read(CoordinatorTerm.FLEET_TERM_KEY)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (termSnapshot === undefined || termSnapshot.term === 0) return;
        const repos = yield* declaredRepos();
        const last = yield* Ref.get(lastDeclaredAccepts);
        if (
          last !== undefined &&
          last.length === repos.length &&
          last.every((repo) => repos.includes(repo))
        )
          return;
        yield* heartbeatNow();
      }),
    );
  });

  // Created, removed, or re-identified projects change what this machine can
  // accept. The watcher recomputes the declared set and heartbeats only when
  // it moved; both streams are optional because tests build the reporter
  // without the persistence store or the enrichment service.
  const acceptsChanges = Stream.merge(
    Option.isNone(applicationEvents)
      ? Stream.never
      : applicationEvents.value.streamApplicationEvents().pipe(
          Stream.filter(
            (stored) => "aggregateKind" in stored && stored.aggregateKind === "project",
          ),
          Stream.as(undefined),
        ),
    Option.match(projectEnrichment, {
      onNone: () => Stream.never as Stream.Stream<string>,
      onSome: (enrichment) =>
        Stream.unwrap(
          Effect.map(enrichment.subscribeChanges, (subscription) =>
            Stream.map(Stream.fromSubscription(subscription), (change) => change.workspaceRoot),
          ),
        ),
    }),
  );

  const start: FleetSummaryReporter["Service"]["start"] = Effect.fn("FleetSummaryReporter.start")(
    function* () {
      yield* scheduler.register(
        "fleet-summary-reporter",
        Effect.andThen(
          registerLocalSessions,
          sendLane.withPermits(1)(
            Effect.gen(function* () {
              for (const key of (yield* Ref.get(tracked)).keys()) yield* report(key);
            }),
          ),
        ),
      );
      yield* forkParked(
        Effect.suspend(heartbeatNow).pipe(
          Effect.andThen(Effect.sleep("30 seconds")),
          Effect.forever,
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, handle).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("fleet summary reporter event stream failed; resubscribing", {
                  cause,
                }),
          ),
          Effect.andThen(Effect.sleep("5 seconds")),
          Effect.forever,
        ),
      );
      yield* forkParked(
        Stream.runForEach(acceptsChanges, checkAccepts).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("fleet accepts watch failed; resubscribing", { cause }),
          ),
          Effect.andThen(Effect.sleep("5 seconds")),
          Effect.forever,
        ),
      );
    },
  );

  return FleetSummaryReporter.of({
    trackTask,
    trackTaskDurable,
    trackAdhoc,
    reportStatus,
    untrack,
    handle,
    heartbeatNow,
    subtaskLeases,
    start,
  });
});

export const layer = Layer.effect(FleetSummaryReporter, make).pipe(
  Layer.provideMerge(CoordinatorTerm.layer),
  Layer.provide(LedgerDb.layer),
);

export const layerForTest = (filename = ":memory:") =>
  Layer.effect(FleetSummaryReporter, make).pipe(
    Layer.provideMerge(CoordinatorTerm.layer),
    Layer.provide(NodeSqliteClient.layer({ filename })),
  );
