import { CommandId, EnvironmentId, type FleetPickupFailure, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";

import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { SessionOpener, projectForRepository } from "../pipeline/sessionOpening.ts";
import { parseWorktreeCheckouts, prepareTaskWorktree } from "../pipeline/taskWorktree.ts";
import { parseRepo, subtaskBranch, worktreeBranch } from "../pipeline/repoAllowlist.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * The deterministic session id of one attempt. Deriving it from the assignment
 * alone means a repeated receipt, a lost response, and a restarted process all
 * name the same thread, so the orchestrator's idempotent commands converge on
 * one session no matter how often the pickup reruns.
 */
const threadIdFor = (pickup: {
  readonly repo: string;
  readonly issue: number;
  readonly taskId: string;
  readonly attempt: number;
}): ThreadId =>
  ThreadId.make(`fleet:${pickup.repo}:${pickup.issue}:${pickup.taskId}:a${pickup.attempt}`);

const LEASE_LOST_REASON = "租约已丢失";
// The reason text is what the pickup row stores and what a resumed report reads
// back, so the code the coordinator receives is derived from it in one place.
const UNREADABLE_REASON = "读不到远端";
const DIVERGED_REASON = "这台电脑上的分支和远端分叉";
const pickupFailureOf = (reason: string): FleetPickupFailure | undefined =>
  reason === UNREADABLE_REASON ? "unreadable" : reason === DIVERGED_REASON ? "diverged" : undefined;

/** Failed stop rounds after which every round also force-stops the thread. */
const FORCE_STOP_AFTER_ROUNDS = 3;

/** A stop that keeps failing logs a warning on its first round, then every this many rounds. */
const WARN_EVERY_ROUNDS = 6;

const sameTask = (
  a: { readonly repo: string; readonly issue: number; readonly taskId: string },
  b: { readonly repo: string; readonly issue: number; readonly taskId: string },
) => a.repo === b.repo && a.issue === b.issue && a.taskId === b.taskId;

const instructions = (branch: string, message: string) =>
  `工作分支 \`${branch}\`；每次提交后 \`git push origin HEAD:${branch}\`；不许 \`--force\`，不开 PR；被拒先 \`git pull --ff-only\`，还推不上就停下说明。\n\n${message}`;

/**
 * Picks up subtask assignments left in `fleet_task_pickups` by the heartbeat.
 * It reads the table itself, not through the reporter's send lane: waiting there
 * would deadlock the renewals pickup depends on. Each round first stops sessions
 * whose lease is lost or attempt replaced, under one lock.
 */
export class FleetTaskExecutor extends Context.Service<
  FleetTaskExecutor,
  {
    /** One reconcile pass, then one pass over every `accepted` pickup row, one at a time. */
    readonly poll: () => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/ledger/FleetTaskExecutor") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const reporter = yield* FleetSummaryReporter.FleetSummaryReporter;
  const opener = yield* SessionOpener;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const lane = yield* Semaphore.make(1);
  // Failed stops per thread, kept until the session is confirmed down.
  const stopFailures = new Map<string, { readonly rounds: number; readonly failure: string }>();

  /** True only once the session is confirmed not running; every other answer is retried. */
  const ensureDown = Effect.fn("FleetTaskExecutor.ensureDown")(function* (id: ThreadId) {
    const previous = stopFailures.get(id);
    const rounds = previous?.rounds ?? 0;
    const failure = yield* Effect.gen(function* () {
      const shell = yield* projections.getThreadShell(id);
      if (shell === null) return undefined;
      const result = yield* threadManagement.interruptThread({
        projectId: shell.projectId,
        threadId: id,
        commandId: CommandId.make(`fleet-lease-stop:${id}:${rounds}`),
        reason:
          previous === undefined
            ? LEASE_LOST_REASON
            : `${LEASE_LOST_REASON}；停会话失败：${previous.failure}`,
      });
      return result.type === "interrupt_requested" ? "已请求中断，会话还没停下" : undefined;
    }).pipe(Effect.catch((error) => Effect.succeed(error.message)));
    if (failure === undefined) {
      stopFailures.delete(id);
      return true;
    }
    stopFailures.set(id, { rounds: rounds + 1, failure });
    // A stuck session is retried every round but only reported on its first failure,
    // then every Nth round, so one dead thread does not flood the log.
    const failedRounds = rounds + 1;
    const reportRound = failedRounds === 1 || failedRounds % WARN_EVERY_ROUNDS === 0;
    if (reportRound) {
      yield* Effect.logWarning("fleet.executor.stop-failed", {
        threadId: id,
        rounds: failedRounds,
        failure,
      });
    }
    if (failedRounds >= FORCE_STOP_AFTER_ROUNDS) {
      if (failedRounds === FORCE_STOP_AFTER_ROUNDS) {
        yield* Effect.logWarning("fleet.executor.force-stop", {
          threadId: id,
          rounds: failedRounds,
        });
      }
      yield* threadManagement.forceStopThread({ threadId: id }).pipe(
        Effect.catch((error) =>
          reportRound
            ? Effect.logWarning("fleet.executor.force-stop-failed", {
                threadId: id,
                failure: error.message,
              })
            : Effect.void,
        ),
      );
    }
    return false;
  });

  /**
   * Marks the rows of lost leases stopped, then stops and untracks every
   * registration that is lost or replaced.
   */
  const reconcileLeases = Effect.fn("FleetTaskExecutor.reconcileLeases")(function* () {
    const leases = yield* reporter.subtaskLeases();
    for (const lease of leases) {
      if (!lease.lost) continue;
      yield* FleetTaskPickups.markStopped(sql, {
        repo: lease.repo,
        issue: lease.issue,
        taskId: lease.taskId,
        attempt: lease.attempt,
        reason: LEASE_LOST_REASON,
      });
    }
    const rows = yield* FleetTaskPickups.list(sql);
    for (const lease of leases) {
      const row = rows.find((candidate) => sameTask(candidate, lease));
      const retired =
        lease.lost ||
        (row !== undefined &&
          (row.attempt > lease.attempt ||
            (row.attempt === lease.attempt && (row.phase === "stopped" || row.phase === "lost"))));
      if (!retired) continue;
      // A lost lease keeps its last board row: a stopped subtask must still read as stopped there.
      if (yield* ensureDown(lease.threadId))
        yield* reporter.untrack(lease.threadId, lease.lost ? { keepRow: true } : undefined);
    }
  });

  const leasesOf = (row: FleetTaskPickups.FleetTaskPickup) =>
    Effect.map(reporter.subtaskLeases(), (leases) =>
      leases.filter((lease) => sameTask(lease, row)),
    );

  const retry = (
    pickup: FleetTaskPickups.FleetTaskPickup,
    reason: string,
  ): Effect.Effect<void, SqlError.SqlError> =>
    FleetTaskPickups.recordRetry(sql, {
      repo: pickup.repo,
      issue: pickup.issue,
      taskId: pickup.taskId,
      attempt: pickup.attempt,
      reason,
    });

  const reportFailure = Effect.fn("FleetTaskExecutor.reportFailure")(function* (
    row: FleetTaskPickups.FleetTaskPickup,
    status: "failed" | "interrupted",
    reason: string,
    incrementTries = false,
  ) {
    yield* FleetTaskPickups.setPhase(sql, {
      ...row,
      phase: status === "failed" ? "reporting-failed" : "reporting-interrupted",
      reason,
      incrementTries,
    });
    const outcome = yield* reporter.reportStatus(
      threadIdFor(row),
      EnvironmentId.make(row.coordinator),
      status,
      pickupFailureOf(reason),
    );
    if (outcome === "untracked") return;
    if (outcome === "recorded") yield* reporter.untrack(threadIdFor(row));
    yield* FleetTaskPickups.setPhase(sql, {
      ...row,
      phase: outcome === "stale" ? "lost" : "stopped",
      reason,
    });
  });

  const failedTry = Effect.fn("FleetTaskExecutor.failedTry")(function* (
    row: FleetTaskPickups.FleetTaskPickup,
    reason: string,
  ) {
    if (row.tries + 1 >= 3) return yield* reportFailure(row, "failed", reason, true);
    return yield* retry(row, reason);
  });

  const pickup = Effect.fn("FleetTaskExecutor.pickup")(function* (
    row: FleetTaskPickups.FleetTaskPickup,
  ) {
    // An older attempt of this task still registered means its session may still
    // run; the next round tries again once the reconcile has confirmed it down.
    if ((yield* leasesOf(row)).some((lease) => lease.attempt < row.attempt)) return;
    // Registration first and durable: the lease renews while the worktree is
    // prepared, and a crash anywhere below reconciles on the next pass. The
    // heartbeat right after return starts the renewal clock now, not at the
    // next periodic round.
    yield* reporter.trackTaskDurable(
      threadIdFor(row),
      {
        fleetId: row.coordinator,
        repo: row.repo,
        issue: row.issue,
        taskId: row.taskId,
        attempt: row.attempt,
        fencing: row.fencing,
      },
      { subtask: true },
    );
    yield* reporter.heartbeatNow();
    if (row.phase === "reporting-failed" || row.phase === "reporting-interrupted") {
      return yield* reportFailure(
        row,
        row.phase === "reporting-failed" ? "failed" : "interrupted",
        row.reason ?? "",
      );
    }
    // The heartbeat is where a lost lease becomes visible; nothing is built for it.
    if ((yield* leasesOf(row)).some((lease) => lease.attempt === row.attempt && lease.lost)) {
      yield* FleetTaskPickups.markStopped(sql, { ...row, reason: LEASE_LOST_REASON });
      return;
    }
    if (row.spec === null) return yield* retry(row, "no-spec");
    const parsed = parseRepo(row.repo);
    if (parsed === undefined) return yield* retry(row, "repo-not-owner-name");
    const project = yield* projectForRepository(projects, parsed.owner, parsed.name);
    if (project === undefined) return yield* retry(row, "no-project");
    const modelSelection = row.spec.modelSelection ?? project.defaultModelSelection;
    if (modelSelection === null) return yield* retry(row, "no-model-selection");

    const branch = subtaskBranch(row.repo, row.issue, row.taskId);
    const rootBranch = worktreeBranch(row.repo, row.issue);
    const cwd = project.workspaceRoot;
    const listed = yield* driver
      .execute({
        operation: "FleetTaskExecutor.worktreeList",
        cwd,
        args: ["worktree", "list", "--porcelain", "-z"],
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const checkouts =
      listed !== null && listed.exitCode === 0
        ? parseWorktreeCheckouts(listed.stdout)
        : new Map<string, { readonly path: string; readonly prunable: boolean }>();
    const existing = yield* git
      .listLocalBranchNames(cwd)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const remoteListed = yield* driver
      .execute({
        operation: "FleetTaskExecutor.remoteBranches",
        cwd,
        args: ["ls-remote", "--heads", "origin"],
        allowNonZeroExit: false,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (remoteListed === null || remoteListed.exitCode !== 0)
      return yield* failedTry(row, UNREADABLE_REASON);
    const remoteBranches = remoteListed.stdout
      .split("\n")
      .map((line) => /[0-9a-f]+\trefs\/heads\/(.+)$/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);

    const prepared = yield* prepareTaskWorktree(git, driver, {
      cwd,
      branch,
      existing,
      remoteBranches,
      checkouts,
      divergence: "reject",
      rootBranch,
      onRemoteReadable: Effect.void,
    });
    if (prepared.kind === "unreadable") return yield* failedTry(row, UNREADABLE_REASON);
    if (prepared.kind === "diverged")
      return yield* reportFailure(row, "interrupted", DIVERGED_REASON);
    if (prepared.kind === "failed") return yield* retry(row, prepared.reason);

    const opened = yield* opener
      .open({
        threadId: threadIdFor(row),
        projectId: project.id,
        branch,
        worktreePath: prepared.path,
        modelSelection,
        text: instructions(branch, row.spec.message),
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(opened))
      return yield* failedTry(
        row,
        `开会话失败：${Cause.prettyErrors(opened.cause)[0]?.message ?? "未知错误"}`,
      );
    const applied = yield* FleetTaskPickups.markOpened(sql, {
      repo: row.repo,
      issue: row.issue,
      taskId: row.taskId,
      attempt: row.attempt,
      threadId: threadIdFor(row),
    });
    // The session is up either way. A row that moved on meanwhile (a newer
    // attempt) or a lease lost during the open makes it one to stop right now.
    if (
      !applied ||
      (yield* leasesOf(row)).some((lease) => lease.attempt === row.attempt && lease.lost)
    )
      yield* reconcileLeases();
  });

  const poll: FleetTaskExecutor["Service"]["poll"] = Effect.fn("FleetTaskExecutor.poll")(
    function* () {
      yield* lane.withPermits(1)(
        Effect.gen(function* () {
          yield* reconcileLeases();
          const rows = yield* FleetTaskPickups.list(sql);
          for (const row of rows) {
            if (
              row.phase !== "accepted" &&
              row.phase !== "reporting-failed" &&
              row.phase !== "reporting-interrupted"
            )
              continue;
            yield* pickup(row).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("fleet.executor.pickup-failed", {
                  repo: row.repo,
                  issue: row.issue,
                  taskId: row.taskId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }
        }),
      );
    },
  );

  return FleetTaskExecutor.of({ poll });
});

export const layer = Layer.effect(FleetTaskExecutor, make);

const POLL_INTERVAL = "10 seconds";

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* FleetRedispatch.FleetRedispatchConfigService;
    if (!config.enabled) return;
    const executor = yield* FleetTaskExecutor;
    const once = executor
      .poll()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("fleet.executor.poll-failed", { cause: Cause.pretty(cause) }),
        ),
      );
    // Sleep first so interruption lands in the sleep, not inside a poll.
    yield* forkParked(Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(once), Effect.forever));
  }),
);
