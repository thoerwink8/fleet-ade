import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeReads from "./nodeReads.ts";
import * as LedgerDb from "./LedgerDb.ts";
import * as Duration from "effect/Duration";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  CommandId,
  FleetClaimStatusResult,
  type FleetTaskStatus,
  FLEET_SUMMARY_PROGRESS_LIMIT,
  FleetClaimHeartbeatResult,
  FleetClaimLeaseResult,
  type FleetClaimsError,
  type FleetSummaryError,
  type OrchestratorMcpFailure,
  type FleetClaim,
  type FleetSummaryReportInput,
  FleetSummaryWriteResult,
  FleetSummarySessionRun,
  phaseFromSessionRun,
  isBlockingApproval,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FleetClaims from "./FleetClaims.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetSummary from "./FleetSummary.ts";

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
  /** Last report fields acknowledged by this coordinator. */
  sent?: SentFields;
  readonly deleting?: boolean;
  readonly lost?: boolean;
  readonly deleteAdhocFirst?: boolean;
  readonly finishing?: boolean;
  readonly released?: boolean;
  /**
   * Set by the executor that picked this subtask up (4b); nothing else sets it.
   * Lease-loss session stops, self-fencing, and report-before-release apply to
   * these entries only: pipeline root claims and launch registrations keep
   * exactly their pre-existing behavior.
   */
  readonly subtaskPickup?: boolean;
  /** Terminal status reached the coordinator; only the release is left. */
  readonly statusReported?: boolean;
  /**
   * Base instant of the local fencing deadline: the send time of the first
   * heartbeat after registration, reset to every successful round for this
   * coordinator. In-memory only: a restart re-bases, which errs toward the
   * lease expiring on the coordinator first, never toward an early stop.
   */
  fencingBaseAt?: number;
}

/** How often the fencing scanner re-checks when every deadline is still far away. */
const SUBTASK_SELF_FENCE_SCAN_MS = 30_000;

/** Milliseconds without a successful round before a picked-up subtask stops itself. */
const SUBTASK_SELF_FENCE_MS = 80_000;

const keyFor = (threadId: string, coordinator: string) => `${threadId}\n${coordinator}`;

/** Reports registered local shells to their coordinators; failed sends remain pending. */
export class FleetSummaryReporter extends Context.Service<
  FleetSummaryReporter,
  {
    /**
     * Explicitly bind a local executor thread to a winning claim and report its
     * shell. `subtaskPickup` marks an entry as executor-picked subtask work:
     * lease loss stops the session, a silent coordinator fences it locally, and
     * finishing reports status before release. Only the 4b executor sets it.
     */
    readonly trackTask: (
      threadId: ThreadId,
      claim: Pick<FleetClaim, "fleetId" | "repo" | "issue" | "taskId" | "attempt" | "fencing">,
      options?: { readonly subtaskPickup?: boolean },
    ) => Effect.Effect<void>;
    /** Register unleased work for one coordinator and report its current shell. */
    readonly trackAdhoc: (threadId: ThreadId, coordinator: EnvironmentId) => Effect.Effect<void>;
    /** Send tombstones to every coordinator; forget a registration once acknowledged. */
    readonly untrack: (threadId: ThreadId) => Effect.Effect<void>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/ledger/FleetSummaryReporter") {}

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
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  yield* NodeReads.migrate;
  const selfId = yield* identity.getEnvironmentId;
  const rows = yield* sql<RegistrationRecord>`
    SELECT thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing,
      subtask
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
          deleting: row.deleting === 1,
          lost: row.deleting === 2,
          deleteAdhocFirst: row.deleting === 3,
          // 4/5 persist the nonrenewable completion transition and its release
          // acknowledgement; 6 is the subtask variant whose terminal status is
          // already reported and only the release remains.
          finishing: row.deleting === 4 || row.deleting === 5 || row.deleting === 6,
          released: row.deleting === 5,
          statusReported: row.deleting === 6,
          subtaskPickup: row.subtask === 1,
        },
      ]),
    ),
  );
  const persist = (entry: TrackedTask) =>
    sql`
    INSERT INTO fleet_summary_registrations (thread_id, kind, coordinator, repo, issue, task_id, sent, deleting, attempt, fencing, subtask)
    VALUES (${entry.threadId}, ${entry.kind}, ${entry.coordinator}, ${entry.repo ?? null},
      ${entry.issue ?? null}, ${entry.taskId ?? null}, ${entry.sent === undefined ? null : encodeSent(entry.sent)},
      ${entry.lost ? 2 : entry.deleting ? 1 : entry.deleteAdhocFirst ? 3 : entry.released ? 5 : entry.statusReported ? 6 : entry.finishing ? 4 : 0}, ${entry.attempt ?? null}, ${entry.fencing ?? null}, ${entry.subtaskPickup === true ? 1 : 0})
    ON CONFLICT(thread_id, coordinator) DO UPDATE SET kind = excluded.kind, coordinator = excluded.coordinator,
      repo = excluded.repo, issue = excluded.issue, task_id = excluded.task_id,
      sent = excluded.sent, deleting = excluded.deleting,
      attempt = excluded.attempt, fencing = excluded.fencing, subtask = excluded.subtask
  `.pipe(Effect.orDie);
  const pendingTracks = new Map<string, { version: symbol; kind: "task" | "adhoc" }>();
  const sendLane = yield* Semaphore.make(1);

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
  ): Effect.fn.Return<SentFields> {
    const branch = shell.branch?.trim().slice(0, 200);
    const commit = yield* resolveCommit(shell);
    return {
      title: shell.title.slice(0, 200),
      sessionRun: shell.status,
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
    if ((entry.lost || entry.finishing) && phaseFromSessionRun(shell.status) !== "done") return;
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
    if (entry.kind === "task" && phaseFromSessionRun(shell.status) === "done" && !entry.released) {
      const finishing = entry.finishing ? entry : { ...entry, finishing: true, lost: false };
      if (finishing !== entry) {
        yield* persist(finishing);
        yield* Ref.update(tracked, (current) => new Map(current).set(key, finishing));
      }
      if (
        finishing.repo === undefined ||
        finishing.issue === undefined ||
        finishing.taskId === undefined ||
        finishing.attempt === undefined ||
        finishing.fencing === undefined
      )
        return;
      // Picked-up subtasks report terminal status before release; a stale
      // answer means a newer attempt owns the row, so the entry is lost.
      // Every other task entry releases exactly as before.
      if (finishing.subtaskPickup === true && !finishing.statusReported) {
        const status: FleetTaskStatus =
          shell.status === "completed" || shell.status === "idle"
            ? "completed"
            : shell.status === "failed" || shell.status === "rolled_back"
              ? "failed"
              : "interrupted";
        const statusInput = {
          repo: finishing.repo,
          issue: finishing.issue,
          taskId: finishing.taskId,
          attempt: finishing.attempt,
          fencing: finishing.fencing,
          status,
        };
        const reportStatus: Effect.Effect<
          FleetClaimStatusResult,
          FleetClaimsError | OrchestratorMcpFailure
        > =
          finishing.coordinator === selfId
            ? fleetClaims.reportStatus({ sessionId: selfId, environmentId: selfId }, statusInput)
            : peers.call({
                environmentId: finishing.coordinator,
                tool: "fleet_report_status",
                arguments: statusInput,
                limits: { runtimeMode: "auto", interactionMode: "default" },
                success: FleetClaimStatusResult,
              });
        const statusOutcome = yield* reportStatus.pipe(
          Effect.map((result) => result.outcome),
          Effect.catch((error) =>
            Effect.logWarning("fleet task status report failed", {
              threadId: finishing.threadId,
              error,
            }).pipe(Effect.as("failed" as const)),
          ),
        );
        if (statusOutcome === "failed") return;
        if (statusOutcome === "stale") {
          const lost = { ...finishing, lost: true };
          yield* persist(lost);
          yield* Ref.update(tracked, (current) => new Map(current).set(key, lost));
          return;
        }
        const reported = { ...finishing, statusReported: true };
        yield* persist(reported);
        yield* Ref.update(tracked, (current) => new Map(current).set(key, reported));
      }
      const input = {
        repo: finishing.repo,
        issue: finishing.issue,
        taskId: finishing.taskId,
        attempt: finishing.attempt,
        fencing: finishing.fencing,
        idempotencyKey: `summary-release:${finishing.threadId}:${finishing.attempt}:${finishing.fencing}`,
      };
      const release: Effect.Effect<
        FleetClaimLeaseResult,
        FleetClaimsError | OrchestratorMcpFailure
      > =
        finishing.coordinator === selfId
          ? fleetClaims.release({ sessionId: selfId, environmentId: selfId }, input)
          : peers.call({
              environmentId: finishing.coordinator,
              tool: "fleet_release",
              arguments: input,
              limits: { runtimeMode: "auto", interactionMode: "default" },
              success: FleetClaimLeaseResult,
            });
      const result = yield* release.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("fleet task release failed", {
            threadId: finishing.threadId,
            error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!result) return;
      const released = { ...finishing, released: true };
      yield* persist(released);
      yield* Ref.update(tracked, (current) => new Map(current).set(key, released));
      yield* report(key);
      return;
    }
    const fields = yield* reportFields(shell);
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

  const untrack: FleetSummaryReporter["Service"]["untrack"] = (threadId) =>
    Effect.suspend(() => {
      for (const key of pendingTracks.keys())
        if (key.startsWith(`${threadId}\n`)) pendingTracks.delete(key);
      return sendLane.withPermits(1)(
        Effect.gen(function* () {
          for (const [key, entry] of yield* Ref.get(tracked)) {
            if (entry.threadId !== threadId) continue;
            const pending = { ...entry, deleting: true, lost: false };
            yield* persist(pending);
            yield* Ref.update(tracked, (current) => new Map(current).set(key, pending));
            yield* report(key);
          }
        }),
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
              (previous.subtaskPickup ?? false) === (entry.subtaskPickup ?? false) &&
              !previous.deleting
                ? previous
                : { ...entry, threadId, deleteAdhocFirst: previous?.kind === "adhoc" };
            if (next !== previous) {
              yield* persist(next);
              yield* Ref.update(tracked, (items) => new Map(items).set(key, next));
            }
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
      ...(options?.subtaskPickup === true ? { subtaskPickup: true } : {}),
    });

  const trackAdhoc: FleetSummaryReporter["Service"]["trackAdhoc"] = (threadId, coordinator) =>
    track(threadId, { kind: "adhoc", coordinator });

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

  const collectAccepts = Effect.fnUntraced(function* () {
    if (Option.isNone(projects)) return [] as ReadonlyArray<string>;
    const repos = new Set<string>();
    let cursor = 0;
    for (;;) {
      const page = yield* projects.value.listPage({ cursor, limit: 50 });
      for (const project of page.projects) {
        const identity = project.repositoryIdentity;
        if (identity !== null && identity !== undefined) {
          // Ownerless identities (unresolvable remotes) name no repository: declaring one would be a lie.
          if (identity.owner !== undefined && identity.name !== undefined) {
            repos.add(`${identity.owner}/${identity.name}`);
          }
        }
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return [...repos];
  });

  const stopPickedUpSession = Effect.fn("FleetSummaryReporter.stopPickedUpSession")(function* (
    entry: TrackedTask,
  ) {
    if (entry.subtaskPickup !== true) return;
    const shell = yield* projections.getThreadShell(entry.threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("fleet lease-loss shell read failed", {
          threadId: entry.threadId,
          error,
        }).pipe(Effect.as(null)),
      ),
    );
    if (shell === null || shell.activeRunId === null) return;
    // The worktree and unpushed commits stay where they are; only the turn stops.
    yield* engine
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`fleet-lease-stop:${entry.threadId}:${shell.activeRunId}`),
        threadId: entry.threadId,
        runId: shell.activeRunId,
        reason: "fleet lease lost",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("fleet lease-loss session stop failed", {
            threadId: entry.threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
  });

  const persistLostAndStop = Effect.fnUntraced(function* (key: string, current: TrackedTask) {
    const lost = { ...current, lost: true };
    yield* persist(lost);
    yield* Ref.update(tracked, (items) => new Map(items).set(key, lost));
    yield* stopPickedUpSession(lost);
  });

  // A machine that answers but is no longer the coordinator can never renew
  // these leases; treating that refusal like a dropped connection would stop
  // sessions on the wrong diagnosis. A successful beat clears the freeze.
  const frozenCoordinators = new Set<string>();

  const scanFencingDeadlines = Effect.fnUntraced(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const entries = yield* Ref.get(tracked);
    let nextWakeMs = SUBTASK_SELF_FENCE_SCAN_MS;
    for (const [key, entry] of entries) {
      if (
        entry.subtaskPickup !== true ||
        entry.deleting ||
        entry.lost ||
        entry.finishing ||
        entry.kind !== "task" ||
        frozenCoordinators.has(entry.coordinator)
      )
        continue;
      const base = entry.fencingBaseAt ?? nowMs;
      const remainingMs = base + SUBTASK_SELF_FENCE_MS - nowMs;
      // Local fencing for picked-up subtasks: no successful round inside the
      // deadline is the coordinator-expired shape from this machine's side,
      // so the session stops before both machines would write.
      if (remainingMs <= 0) {
        yield* persistLostAndStop(key, entry);
        continue;
      }
      if (remainingMs < nextWakeMs) nextWakeMs = remainingMs;
    }
    return nextWakeMs;
  });

  const fencingLoop = Effect.forever(
    Effect.flatMap(scanFencingDeadlines(), (waitMs) => Effect.sleep(Duration.millis(waitMs))),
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
      let sequence = 0;
      yield* forkParked(
        sendLane
          .withPermits(1)(
            Effect.gen(function* () {
              const entries = [...(yield* Ref.get(tracked)).values()];
              const coordinators = new Map<EnvironmentId, Array<TrackedTask>>();
              for (const entry of entries) {
                if (entry.deleting === true || entry.lost === true || entry.finishing === true)
                  continue;
                const list = coordinators.get(entry.coordinator) ?? [];
                list.push(entry);
                coordinators.set(entry.coordinator, list);
              }
              sequence += 1;
              // Read once per round: the newest term this machine knows rides every
              // heartbeat so the coordinator can refuse renewals it lost the term for.
              const termSnapshot = yield* coordinatorTerms
                .read(CoordinatorTerm.FLEET_TERM_KEY)
                .pipe(
                  // A term-read failure must not stop renewals: the coordinator still
                  // fences its own writes, and an older client never carried a term.
                  Effect.catch((error) =>
                    Effect.logWarning("fleet heartbeat term read failed", {
                      message: error.message,
                    }).pipe(Effect.as(undefined)),
                  ),
                );
              const term = termSnapshot?.term;
              // An active fleet hears from every machine that can execute, idle
              // or not: the supplemental group keeps the lease payload byte-for-byte
              // what it was for entries, while the coordinator's own group carries
              // the accepts declaration machine selection reads.
              const accepts = term !== undefined && term > 0 ? yield* collectAccepts() : undefined;
              const coordinatorId = termSnapshot?.coordinatorId ?? undefined;
              if (
                accepts !== undefined &&
                coordinatorId !== undefined &&
                !coordinators.has(coordinatorId as EnvironmentId)
              ) {
                coordinators.set(coordinatorId as EnvironmentId, []);
              }
              const roundStartedAt = DateTime.toEpochMillis(yield* DateTime.now);
              // First send bases the fencing clock of entries that have none
              // yet: a coordinator that never answers at all fences them at
              // the deadline counted from this round.
              yield* Ref.update(tracked, (items) => {
                const next = new Map(items);
                for (const taskList of coordinators.values()) {
                  for (const task of taskList) {
                    const key = keyFor(task.threadId, task.coordinator);
                    const current = next.get(key);
                    if (current !== undefined && current.fencingBaseAt === undefined) {
                      next.set(key, { ...current, fencingBaseAt: roundStartedAt });
                    }
                  }
                }
                return next;
              });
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
                    ...(term === undefined ? {} : { term }),
                    ...(accepts !== undefined && environmentId === coordinatorId
                      ? { accepts: { repos: accepts } }
                      : {}),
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
                  return send.pipe(
                    Effect.timeout("20 seconds"),
                    Effect.tap(() => {
                      frozenCoordinators.delete(environmentId);
                      // A successful round re-bases every entry this coordinator
                      // leases: the fencing clock always measures from proof of life.
                      return Ref.update(tracked, (items) => {
                        const next = new Map(items);
                        for (const task of tasks) {
                          const key = keyFor(task.threadId, task.coordinator);
                          const current = next.get(key);
                          if (current !== undefined) {
                            next.set(key, { ...current, fencingBaseAt: roundStartedAt });
                          }
                        }
                        return next;
                      });
                    }),
                    Effect.tap((result) =>
                      Effect.forEach(
                        result.results,
                        (item) => {
                          if (item.outcome === "renewed") return Effect.void;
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
                            yield* persistLostAndStop(key, current);
                          });
                        },
                        { discard: true },
                      ),
                    ),
                    Effect.catch((error) => {
                      const notCoordinator =
                        (error._tag === "FleetClaimsError" && error.reason === "not-coordinator") ||
                        // peers.call never carries FleetClaimsError.reason: the
                        // refusal arrives as a message over the wire, and the
                        // fixed coordinator prefix is the only signal there is.
                        (error._tag === "OrchestratorMcpFailure" &&
                          error.message.startsWith(
                            "This environment is not the fleet coordinator",
                          ));
                      if (notCoordinator) {
                        frozenCoordinators.add(environmentId);
                        return Effect.logWarning("fleet heartbeat refused: not the coordinator", {
                          environmentId,
                        });
                      }
                      return Effect.logWarning("fleet heartbeat failed", {
                        environmentId,
                        code:
                          error._tag === "FleetClaimsError"
                            ? error.reason
                            : error._tag === "OrchestratorMcpFailure"
                              ? error.code
                              : "timeout",
                      });
                    }),
                  );
                },
                { discard: true, concurrency: "unbounded" },
              );
              return undefined;
            }),
          )
          .pipe(Effect.andThen(Effect.sleep("30 seconds")), Effect.forever),
      );
      yield* forkParked(fencingLoop);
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
    },
  );

  return FleetSummaryReporter.of({ trackTask, trackAdhoc, untrack, handle, start });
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
