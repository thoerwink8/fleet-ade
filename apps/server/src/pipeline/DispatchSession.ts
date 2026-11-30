import {
  CommandId,
  MessageId,
  FleetClaimsError,
  PipelineRunsError,
  ServerSettingsError,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Command,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { forkParked } from "../serverActivation.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PipelineGitHubIssues, type PipelineIssue } from "./GitHubIssues.ts";
import { DEFAULT_REPO, LOCAL_LABEL, parseRepo, resolveWorktreeBranch } from "./repoAllowlist.ts";
import { PipelineBudget } from "./budget.ts";
import { PipelineRuns, type PipelineRunNote } from "./PipelineRuns.ts";
import { shouldAdvancePipelineRun } from "./pipelineAdvance.ts";
import { SessionEndInbox, type SessionEndEntry } from "./SessionEndInbox.ts";
import * as FleetSummaryReporter from "../ledger/FleetSummaryReporter.ts";
import * as ClaimLease from "./claimLease.ts";
import { orderedCandidates, pickRouteCandidate } from "./routeCandidates.ts";

const STUCK_SESSION_FAILED = "会话失败";
const STUCK_TIMEOUT = "超时";
const STUCK_CANCELLED = "取消";

/** A run the session step can still move. Later states belong to later issues. */
const OPEN_STATUSES = ["claimed", "session"] as const;

interface OpenRun {
  readonly id: number;
  readonly repository: string;
  readonly issueNumber: number;
  readonly title: string;
  readonly status: (typeof OPEN_STATUSES)[number];
  readonly threadId: string | null;
  readonly sessionStartedAt: string | null;
  readonly sessionEndedAt: string | null;
  readonly renewedOnce: boolean;
  readonly controllerThreadId: string | null;
}

const OpenRunRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  issueNumber: Schema.Int,
  title: Schema.String,
  status: Schema.Literals(OPEN_STATUSES),
  threadId: Schema.NullOr(Schema.String),
  sessionStartedAt: Schema.NullOr(Schema.String),
  sessionEndedAt: Schema.NullOr(Schema.String),
  renewedOnce: Schema.Boolean,
  controllerThreadId: Schema.NullOr(Schema.String),
});

export interface DispatchedSession {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly branch: string;
  readonly worktreePath: string;
  readonly modelSelection: ModelSelection;
  readonly text: string;
}

/**
 * What opening a session does. The live one dispatches `thread.create` then one
 * `message.dispatch` carrying the issue body. Tests replace it and count calls.
 */
interface SessionOpenerShape {
  readonly open: (
    session: DispatchedSession,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
}

export class SessionOpener extends Context.Service<SessionOpener, SessionOpenerShape>()(
  "t3/pipeline/DispatchSession/SessionOpener",
) {}

/** `git worktree list --porcelain -z`: records split on two NULs, fields on one. */
const parseWorktreeCheckouts = (
  porcelain: string,
): ReadonlyMap<string, { readonly path: string; readonly prunable: boolean }> => {
  const paths = new Map<string, { readonly path: string; readonly prunable: boolean }>();
  for (const record of porcelain.split("\0\0")) {
    const fields = record.split("\0");
    const worktree = fields
      .find((field) => field.startsWith("worktree "))
      ?.slice("worktree ".length);
    const branch = fields
      .find((field) => field.startsWith("branch refs/heads/"))
      ?.slice("branch refs/heads/".length);
    if (
      worktree !== undefined &&
      worktree.length > 0 &&
      branch !== undefined &&
      branch.length > 0
    ) {
      paths.set(branch, {
        path: worktree,
        prunable: fields.some((field) => field.startsWith("prunable")),
      });
    }
  }
  return paths;
};

const decodeOpenRuns = Schema.decodeUnknownEffect(Schema.Array(OpenRunRow));

const matchesRepository = (
  owner: string | undefined,
  name: string | undefined,
  expectedOwner: string,
  expectedName: string,
): boolean => owner === expectedOwner && name === expectedName;

const minutesSince = (startedAt: string, now: DateTime.DateTime): number | undefined => {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return undefined;
  return (DateTime.toEpochMillis(now) - started) / 60_000;
};

const failNote = (terminal: SessionEndEntry["status"]): PipelineRunNote =>
  terminal === "cancelled"
    ? { status: "stuck", stuckReason: STUCK_CANCELLED }
    : { status: "stuck", stuckReason: STUCK_SESSION_FAILED };

interface DispatchSessionShape {
  readonly tick: Effect.Effect<
    void,
    | FleetClaimsError
    | PipelineRunsError
    | ProjectService.ProjectOperationError
    | Schema.SchemaError
    | ServerSettingsError
    | SqlError.SqlError
  >;
}

const make = Effect.gen(function* () {
  const runs = yield* PipelineRuns;
  const budget = yield* PipelineBudget;
  const issues = yield* PipelineGitHubIssues;
  const inbox = yield* SessionEndInbox;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const opener = yield* SessionOpener;
  const reporter = yield* FleetSummaryReporter.FleetSummaryReporter;
  const leasePort = yield* ClaimLease.ClaimLeasePort;

  const openRuns = Effect.fn("DispatchSession.openRuns")(function* () {
    const listed = yield* runs.list;
    return yield* decodeOpenRuns(
      listed.runs.filter((run) => run.status === "claimed" || run.status === "session"),
    );
  });

  // The run's claim token is the durable binding; re-track every tick so a crash
  // between open and the first registration reconciles on the next pass.
  const bindLease = Effect.fn("DispatchSession.bindLease")(function* (run: OpenRun) {
    if (run.threadId === null) return;
    const claimToken = yield* runs
      .claimTokenForRun(run.id)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("pipeline.dispatch.lease-token-read-failed", { error }).pipe(
            Effect.as(null),
          ),
        ),
      );
    if (claimToken === null) return;
    const claim = yield* Effect.try({
      try: () => ClaimLease.decodeLeaseToken(claimToken),
      catch: () => undefined,
    }).pipe(Effect.option);
    if (Option.isNone(claim)) return;
    yield* reporter.trackTask(ThreadId.make(run.threadId), claim.value).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("pipeline.dispatch.lease-bind-failed", {
          issueNumber: run.issueNumber,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });
  const projectForRepository = Effect.fn("DispatchSession.projectForRepository")(function* (
    owner: string,
    name: string,
  ) {
    let cursor = 0;
    for (;;) {
      const page = yield* projects.listPage({ cursor, limit: 50 });
      const match = page.projects.find(
        (project) =>
          project.repositoryIdentity !== null &&
          project.repositoryIdentity !== undefined &&
          matchesRepository(
            project.repositoryIdentity.owner,
            project.repositoryIdentity.name,
            owner,
            name,
          ),
      );
      if (match !== undefined) return match;
      if (page.nextCursor === null) return undefined;
      cursor = page.nextCursor;
    }
  });

  const stick = (issueNumber: number, note: PipelineRunNote, repository: string) =>
    note.status === "stuck" && note.stuckReason != null
      ? budget.settle(
          issueNumber,
          {
            reason: note.stuckReason,
            ...(note.detail !== undefined ? { detail: note.detail } : {}),
            ...(note.sessionEndedAt !== undefined ? { sessionEndedAt: note.sessionEndedAt } : {}),
          },
          repository,
        )
      : runs.note(issueNumber, note, repository);

  const applyEnd = Effect.fn("DispatchSession.applyEnd")(function* (
    run: OpenRun,
    entry: SessionEndEntry,
  ) {
    if (entry.status === "completed") {
      const headKnown = entry.headLookup === "found" && entry.headSha !== undefined;
      yield* stick(
        run.issueNumber,
        {
          status: "session",
          sessionEndedAt: entry.endedAt,
          ...(headKnown
            ? { headSha: entry.headSha, detail: null }
            : { detail: "会话结束但查不到 head" }),
        },
        run.repository,
      );
      return;
    }
    const terminal =
      entry.status === "cancelled"
        ? "取消"
        : entry.status === "interrupted"
          ? "interrupted"
          : "failed";
    yield* stick(
      run.issueNumber,
      {
        ...failNote(entry.status),
        sessionEndedAt: entry.endedAt,
        detail: `原终态 ${terminal}`,
      },
      run.repository,
    );
  });

  // Consecutive unreadable remote-head rounds per run id. In-memory only: a
  // restart resets the budget, which errs toward more retries, never fewer.
  const remoteHeadFailures = new Map<number, number>();

  const dispatchClaimed = Effect.fn("DispatchSession.dispatchClaimed")(function* (
    run: OpenRun,
    issue: PipelineIssue,
    model: ModelSelection,
    now: string,
  ) {
    const failed = (detail: string) =>
      stick(
        run.issueNumber,
        { status: "stuck", stuckReason: STUCK_SESSION_FAILED, detail },
        run.repository,
      ).pipe(
        Effect.tap(() =>
          Effect.logWarning("pipeline.dispatch.session-failed", {
            issueNumber: run.issueNumber,
            detail,
          }),
        ),
      );
    const repo = parseRepo(run.repository);
    if (repo === undefined) return yield* failed("repository is not owner/name");
    if (repo.slug !== DEFAULT_REPO) {
      // The label tells the old engine to stay away from this issue; writing it
      // unconfirmed could strand the issue on the wrong engine. A token read error
      // propagates: unreadable means the lease cannot be confirmed, never legacy.
      const claimToken = yield* runs.claimTokenForRun(run.id);
      const confirmation = yield* leasePort.confirmLease(
        ClaimLease.leaseFromClaimToken(claimToken) ?? null,
      );
      if (confirmation !== "held" && confirmation !== "legacy") {
        return yield* failed(
          confirmation === "missing" ? "租约行没了，拒打标签" : "租约被接管，拒打标签",
        );
      }
      yield* issues
        .addLabel(run.issueNumber, LOCAL_LABEL, repo)
        .pipe(Effect.mapError((cause) => new PipelineRunsError({ cause })));
    }
    const project = yield* projectForRepository(repo.owner, repo.name);
    if (project === undefined) return yield* failed("no project for this repository");
    const cwd = project.workspaceRoot;
    const listed = yield* driver
      .execute({
        operation: "DispatchSession.worktreeList",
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
    // A legacy `<prefix>/<issue>-<slug>` branch names the same issue's work. Whether
    // it survives locally, on the remote, or only as the checkout, the run keeps it:
    // renaming would strand pushed commits and any pull request opened on that name.
    // A remote read failure refuses the dispatch rather than guessing a fresh name.
    const remoteListed = yield* driver
      .execute({
        operation: "DispatchSession.remoteBranches",
        cwd,
        args: ["ls-remote", "--heads", "origin"],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError((cause) => new PipelineRunsError({ cause })));
    if (remoteListed.exitCode !== 0) return yield* failed("remote branches were not read");
    const remoteBranches = remoteListed.stdout
      .split("\n")
      .map((line) => /[0-9a-f]+\trefs\/heads\/(.+)$/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
    const branch = resolveWorktreeBranch(run.repository, run.issueNumber, {
      checkedOut: [...checkouts.keys()],
      local: existing,
      remote: remoteBranches,
    });
    const occupied = checkouts.get(branch);
    let worktreePath: string;
    if (occupied !== undefined && !occupied.prunable) {
      // A redispatch finds the first attempt's checkout; reuse it so no work is discarded.
      worktreePath = occupied.path;
    } else {
      if (occupied !== undefined) {
        // The directory is gone but the registration still blocks `git worktree add`.
        yield* driver
          .execute({
            operation: "DispatchSession.removeStaleWorktree",
            cwd,
            args: ["worktree", "remove", "--force", occupied.path],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
      }
      // A machine that takes the work over continues the pushed commits: fetch the
      // remote head of this branch first and fall back to main only for a branch
      // that was never pushed. Reading the remote head is what makes takeover lossless.
      const remoteHeadExit = yield* git
        .fetchWorktreeBaseCommit({ cwd, refName: branch })
        .pipe(Effect.exit);
      // A read failure is not "never pushed": falling back to main would restart
      // the branch from scratch. The run keeps its renewal and retries next
      // tick, but the board must show why it is waiting, and a failure that
      // never clears goes through the normal failed path instead of spinning.
      const retryUnreadableHead = Effect.gen(function* () {
        const failures = (remoteHeadFailures.get(run.id) ?? 0) + 1;
        remoteHeadFailures.set(run.id, failures);
        yield* Effect.logWarning("pipeline.dispatch.remote-head-unreadable", {
          issueNumber: run.issueNumber,
          branch,
          failures,
        });
        if (failures >= REMOTE_HEAD_READ_FAILURE_CAP) {
          remoteHeadFailures.delete(run.id);
          return yield* failed(`连续 ${failures} 轮读不到远端分支头，无法接手`);
        }
        yield* runs.note(
          run.issueNumber,
          { detail: "读不到远端分支头，下一轮重试" },
          run.repository,
        );
      });
      if (Exit.isFailure(remoteHeadExit)) return yield* retryUnreadableHead;
      const remoteHead = remoteHeadExit.value;
      // The branch names came from ls-remote moments ago: a branch that listing
      // shows but the head read cannot resolve is the same "cannot read" case,
      // not a never-pushed one. Falling back to main here would restart pushed
      // work from scratch exactly like a transport failure would.
      if (remoteHead === null && remoteBranches.includes(branch)) return yield* retryUnreadableHead;
      if (remoteHeadFailures.delete(run.id)) {
        // Recovery writes once: the detail belongs to the failure rounds only.
        yield* runs.note(run.issueNumber, { detail: null }, run.repository);
      }
      if (existing.includes(branch)) {
        if (remoteHead !== null) {
          // A stale local branch fast-forwards to the pushed head; a diverged one is
          // kept, since either direction could hold unpushed work.
          const localSha = yield* driver
            .execute({
              operation: "DispatchSession.localBranchHead",
              cwd,
              args: ["rev-parse", "--verify", `refs/heads/${branch}`],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          const ancestor = yield* driver
            .execute({
              operation: "DispatchSession.localBranchAncestor",
              cwd,
              args: [
                "merge-base",
                "--is-ancestor",
                localSha?.stdout.trim() ?? "",
                remoteHead.commitSha,
              ],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (
            ancestor !== null &&
            ancestor.exitCode === 0 &&
            localSha !== null &&
            localSha.stdout.trim() !== remoteHead.commitSha
          ) {
            yield* driver
              .execute({
                operation: "DispatchSession.advanceStaleBranch",
                cwd,
                args: ["branch", "--force", "--", branch, remoteHead.commitSha],
                allowNonZeroExit: true,
              })
              .pipe(Effect.orElseSucceed(() => null));
          }
        }
        const reused = yield* git
          .createWorktree({
            cwd,
            refName: branch,
            path: null,
          })
          .pipe(Effect.exit);
        if (Exit.isFailure(reused)) return yield* failed("worktree was not created");
        worktreePath = reused.value.worktree.path;
      } else {
        const base =
          remoteHead ??
          (yield* git
            .fetchWorktreeBaseCommit({ cwd, refName: "main" })
            .pipe(Effect.orElseSucceed(() => null)));
        if (base === null) return yield* failed("remote base main is unavailable");
        const created = yield* git
          .createWorktree({
            cwd,
            refName: base.commitSha,
            newRefName: branch,
            baseRefName: `refs/remotes/${base.remoteRefName}`,
            path: null,
          })
          .pipe(Effect.exit);
        if (Exit.isFailure(created)) return yield* failed("worktree was not created");
        worktreePath = created.value.worktree.path;
      }
    }
    const threadId = ThreadId.make(
      `pipeline:${issue.number}:${run.id}${run.renewedOnce ? ":retry" : ""}`,
    );
    const opened = yield* opener
      .open({
        threadId,
        projectId: project.id,
        branch,
        worktreePath,
        modelSelection: model,
        text: issue.body,
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(opened)) return yield* failed("session was not opened");
    yield* stick(
      run.issueNumber,
      { status: "session", threadId, sessionStartedAt: now },
      run.repository,
    );
    yield* bindLease({ ...run, threadId });
  });

  const tick = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const pending = yield* openRuns();
    if (pending.every((run) => !shouldAdvancePipelineRun(current.pipelineEnabled, run))) return;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const timeout = Duration.toMillis(Duration.minutes(current.pipelineSessionTimeoutMinutes));
    const ends = yield* inbox.list;
    const endByThread = new Map(ends.map((entry) => [entry.threadId, entry]));

    for (const run of pending) {
      if (!shouldAdvancePipelineRun(current.pipelineEnabled, run)) continue;
      if (run.status === "session") {
        if (run.sessionEndedAt !== null) continue;
        yield* bindLease(run);
        const entry =
          run.threadId === null ? undefined : endByThread.get(ThreadId.make(run.threadId));
        if (entry !== undefined) {
          yield* applyEnd(run, entry);
          continue;
        }
        const elapsed =
          run.sessionStartedAt === null ? undefined : minutesSince(run.sessionStartedAt, now);
        if (elapsed !== undefined && elapsed * 60_000 > timeout) {
          yield* stick(
            run.issueNumber,
            {
              status: "stuck",
              stuckReason: STUCK_TIMEOUT,
              sessionEndedAt: nowIso,
              detail: "超时",
            },
            run.repository,
          );
        }
        continue;
      }

      if (!current.pipelineRepos.includes(run.repository)) continue;
      if (run.threadId !== null) continue;
      const picked = pickRouteCandidate(orderedCandidates(current.pipelineAuthorModel));
      if (picked.kind === "stuck") {
        yield* stick(
          run.issueNumber,
          { status: "stuck", stuckReason: picked.reason },
          run.repository,
        );
        continue;
      }
      const model = picked.model;
      const repo = parseRepo(run.repository);
      if (repo === undefined) {
        yield* stick(
          run.issueNumber,
          { status: "stuck", stuckReason: STUCK_SESSION_FAILED, detail: "仓名不是 owner/name" },
          run.repository,
        );
        continue;
      }
      const issue = yield* issues.read(run.issueNumber, repo).pipe(Effect.option);
      if (Option.isNone(issue)) {
        yield* stick(
          run.issueNumber,
          {
            status: "stuck",
            stuckReason: STUCK_SESSION_FAILED,
            detail: "读不到这张单",
          },
          run.repository,
        );
        continue;
      }
      if ((yield* openRuns()).some((item) => item.status === "session")) continue;
      yield* dispatchClaimed(run, issue.value, model, nowIso);
    }
  }).pipe(Effect.withSpan("DispatchSession.tick"));

  return { tick };
});

export class DispatchSession extends Context.Service<DispatchSession, DispatchSessionShape>()(
  "t3/pipeline/DispatchSession",
) {}

const liveOpener = Layer.effect(
  SessionOpener,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const open = Effect.fn("DispatchSession.open")(function* (session: DispatchedSession) {
      const create: OrchestrationV2Command = {
        type: "thread.create",
        commandId: CommandId.make(`pipeline:create:${session.threadId}`),
        threadId: session.threadId,
        projectId: session.projectId,
        title: session.branch,
        modelSelection: session.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: session.branch,
        worktreePath: session.worktreePath,
        createdBy: "system",
        creationSource: "server",
      };
      yield* orchestrator.dispatch(create);
      const message: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId: CommandId.make(`pipeline:message:${session.threadId}`),
        threadId: session.threadId,
        messageId: MessageId.make(`pipeline:message:${session.threadId}`),
        text: session.text,
        attachments: [],
        modelSelection: session.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      };
      yield* orchestrator.dispatch(message);
    });
    return SessionOpener.of({ open });
  }),
);

export const layer = Layer.effect(DispatchSession, make);

export const layerLive = layer.pipe(Layer.provide(liveOpener));

const TICK_INTERVAL = Duration.minutes(5);
/** Consecutive unreadable remote-head rounds before the failure goes through the normal failed path. */
const REMOTE_HEAD_READ_FAILURE_CAP = 3;

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const session = yield* DispatchSession;
    yield* forkParked(
      session.tick.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("pipeline.dispatch.tick-failed", { cause: Cause.pretty(cause) }),
        ),
        Effect.repeat(Schedule.spaced(TICK_INTERVAL)),
      ),
    );
  }),
);
