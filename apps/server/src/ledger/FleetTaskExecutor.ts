import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";

import * as FleetSummaryReporter from "./FleetSummaryReporter.ts";
import * as FleetTaskPickups from "./FleetTaskPickups.ts";
import * as FleetRedispatch from "./FleetRedispatch.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { SessionOpener, projectForRepository } from "../pipeline/sessionOpening.ts";
import { parseWorktreeCheckouts, prepareTaskWorktree } from "../pipeline/taskWorktree.ts";
import { parseRepo, subtaskBranch, worktreeBranch } from "../pipeline/repoAllowlist.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Stream from "effect/Stream";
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

const instructions = (branch: string, message: string) =>
  `工作分支 \`${branch}\`；每次提交后 \`git push origin HEAD:${branch}\`；不许 \`--force\`，不开 PR；被拒先 \`git pull --ff-only\`，还推不上就停下说明。\n\n${message}`;

/**
 * Picks up subtask assignments left in `fleet_task_pickups` by the heartbeat.
 * The loop reads the table itself instead of riding the reporter's send lane: a
 * synchronous wait inside that lane would deadlock the renewals this pickup
 * depends on. The same loop serves live receipts and restart recovery.
 */
export class FleetTaskExecutor extends Context.Service<
  FleetTaskExecutor,
  {
    /** One pass over every `accepted` pickup row. Rows are taken one at a time. */
    readonly poll: () => Effect.Effect<void, SqlError.SqlError>;
    /** Stop the local session of a lease the reporter declared lost. Idempotent. */
    readonly handleLeaseLost: (
      event: FleetSummaryReporter.FleetLeaseLost,
    ) => Effect.Effect<void, unknown>;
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

  const stopThread = Effect.fn("FleetTaskExecutor.stopThread")(function* (threadId: string) {
    const id = ThreadId.make(threadId);
    const shell = yield* projections.getThreadShell(id);
    if (shell !== null) {
      yield* threadManagement.interruptThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`fleet-lease-stop:${threadId}`),
        threadId: id,
        reason: "Fleet lease lost",
      });
    }
  });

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
    // Stop the old attempt before registering or opening its replacement.
    if (row.previousThreadId !== null) {
      yield* stopThread(row.previousThreadId);
      yield* reporter.untrack(ThreadId.make(row.previousThreadId));
      yield* FleetTaskPickups.clearPreviousThread(sql, {
        repo: row.repo,
        issue: row.issue,
        taskId: row.taskId,
        attempt: row.attempt,
        threadId: row.previousThreadId,
      });
    }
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
      return yield* failedTry(row, "读不到远端");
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
    if (prepared.kind === "unreadable") return yield* failedTry(row, "读不到远端");
    if (prepared.kind === "diverged")
      return yield* reportFailure(row, "interrupted", "这台电脑上的分支和远端分叉");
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
    // The session is open even if the write misses: a newer attempt re-armed
    // the row underneath this slow pickup, so the just-opened session is the
    // superseded one and is stopped right away.
    const applied = yield* FleetTaskPickups.markOpened(sql, {
      repo: row.repo,
      issue: row.issue,
      taskId: row.taskId,
      attempt: row.attempt,
      threadId: threadIdFor(row),
    });
    if (!applied) {
      yield* stopThread(threadIdFor(row));
      yield* reporter.untrack(threadIdFor(row));
    }
  });

  const handleLeaseLost: FleetTaskExecutor["Service"]["handleLeaseLost"] = Effect.fn(
    "FleetTaskExecutor.handleLeaseLost",
  )(function* (event) {
    const rows = yield* FleetTaskPickups.list(sql);
    for (const row of rows) {
      if (row.previousThreadId === event.threadId) {
        // The lost lease belongs to an already-superseded attempt: just make
        // sure its session is down; the live attempt is untouched.
        yield* stopThread(row.previousThreadId);
        yield* reporter.untrack(ThreadId.make(row.previousThreadId));
        yield* FleetTaskPickups.clearPreviousThread(sql, {
          repo: row.repo,
          issue: row.issue,
          taskId: row.taskId,
          attempt: row.attempt,
          threadId: row.previousThreadId,
        });
        return;
      }
      if (row.threadId !== event.threadId) continue;
      // Rows reporting a terminal status own their final transition; their
      // session is already down, and a lost lease makes the report stale,
      // which the reporting flow records on its own.
      if (row.phase === "reporting-failed" || row.phase === "reporting-interrupted") return;
      // Terminal rows are exactly what a repeated event looks like: the stop
      // already happened, nothing to redo.
      if (row.phase === "stopped" || row.phase === "lost") return;
      yield* stopThread(row.threadId);
      yield* FleetTaskPickups.markStopped(sql, {
        repo: row.repo,
        issue: row.issue,
        taskId: row.taskId,
        attempt: row.attempt,
        reason: "租约已丢失",
      });
      yield* reporter.untrack(event.threadId);
      return;
    }
  });

  const poll: FleetTaskExecutor["Service"]["poll"] = Effect.fn("FleetTaskExecutor.poll")(
    function* () {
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
    },
  );

  return FleetTaskExecutor.of({ poll, handleLeaseLost });
});

export const layer = Layer.effect(FleetTaskExecutor, make);

const POLL_INTERVAL = "10 seconds";
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* FleetRedispatch.FleetRedispatchConfigService;
    if (!config.enabled) return;
    const executor = yield* FleetTaskExecutor;
    const reporter = yield* FleetSummaryReporter.FleetSummaryReporter;
    const once = executor
      .poll()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("fleet.executor.poll-failed", { cause: Cause.pretty(cause) }),
        ),
      );
    // Sleep first so interruption lands in the sleep, not inside a poll.
    yield* forkParked(Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(once), Effect.forever));
    // Lease losses stop their local sessions as long as this worker lives.
    yield* forkParked(
      Stream.runForEach(reporter.leaseLost, (event) =>
        executor.handleLeaseLost(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("fleet.executor.lease-lost-failed", {
              threadId: event.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      ),
    );
  }),
);
