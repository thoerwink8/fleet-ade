import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type Project,
  type ThreadId,
  ThreadMoveProjectFailureCode,
  type ThreadMoveProjectInput,
  type ThreadMoveProjectResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FleetSummaryReporter from "../ledger/FleetSummaryReporter.ts";
import {
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
} from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

export class ThreadProjectMoveError extends Schema.TaggedError<ThreadProjectMoveError>()(
  "ThreadProjectMoveError",
  {
    reason: Schema.String,
    code: Schema.optional(ThreadMoveProjectFailureCode),
    threadTitle: Schema.optional(Schema.String),
    partial: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const isDispatchError = Schema.is(OrchestratorDispatchError);

export class ThreadProjectMove extends Context.Service<
  ThreadProjectMove,
  {
    /**
     * Moves an idle thread, its subagents, side chats and scheduled tasks to another project.
     * A worktree stays only in the same repository; forks stay. Repeating a failed move finishes it.
     * Not an MCP tool, like turning a No project thread into a project: people own that choice.
     */
    readonly move: (
      input: ThreadMoveProjectInput,
    ) => Effect.Effect<ThreadMoveProjectResult, ThreadProjectMoveError>;
  }
>()("t3/project/ThreadProjectMove") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const fleet = yield* FleetSummaryReporter.FleetSummaryReporter;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const randomId = random.uuidV4();

  const fail = (reason: string) => (cause: unknown) =>
    new ThreadProjectMoveError({ reason, code: "failed", cause });
  const refuse = (code: ThreadMoveProjectFailureCode, reason: string, threadTitle?: string) =>
    new ThreadProjectMoveError({
      reason,
      code,
      ...(threadTitle === undefined ? {} : { threadTitle }),
    });

  // The orchestrator's refusals carry a code; anything lower-level is a plain failure.
  const moveFailure = (fallback: string, threadTitle: string) => (cause: unknown) =>
    new ThreadProjectMoveError({
      reason:
        isDispatchError(cause) && typeof cause.cause === "string"
          ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
          : fallback,
      code: isDispatchError(cause) ? (cause.moveFailure ?? "failed") : "failed",
      threadTitle,
      cause,
    });

  /** Subagents and side chats live inside their parent's view, so they move with it. A fork does not. */
  const attachedThreads = Effect.fn("ThreadProjectMove.attachedThreads")(
    function* (root: OrchestrationV2ThreadShell) {
      const attached: Array<OrchestrationV2ThreadShell> = [];
      const seen = new Set<ThreadId>([root.id]);
      const queue = [root];
      for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
        const records = yield* threads.getThreadRecords(
          parent.id,
          ["subagents", "contextTransfers"],
          { turnItemTypes: [] },
        );
        const childIds = [
          ...records.subagents.flatMap((task) =>
            task.childThreadId === null ? [] : [task.childThreadId],
          ),
          ...records.contextTransfers.flatMap((transfer) =>
            transfer.type === "fork" && transfer.sourceThreadId === parent.id
              ? [transfer.targetThreadId]
              : [],
          ),
        ];
        for (const childId of childIds) {
          if (seen.has(childId)) continue;
          seen.add(childId);
          const child = yield* threads.getThreadShell(childId);
          if (
            child === null ||
            child.deletedAt !== null ||
            child.lineage.parentThreadId !== parent.id ||
            !(child.lineage.relationshipToParent === "subagent" || child.lineage.sideChat === true)
          ) {
            continue;
          }
          attached.push(child);
          queue.push(child);
        }
      }
      return attached;
    },
    Effect.mapError(fail("无法读取会话的子代理和侧聊。")),
  );

  const sameRepository = Effect.fn("ThreadProjectMove.sameRepository")(function* (
    source: Project | undefined,
    target: Project,
  ) {
    if (source === undefined) return false;
    if (source.workspaceRoot === target.workspaceRoot) return true;
    const [from, to] = yield* Effect.all(
      [identities.resolve(source.workspaceRoot), identities.resolve(target.workspaceRoot)],
      { concurrency: 2 },
    );
    return from !== null && to !== null && from.canonicalKey === to.canonicalKey;
  });

  /** Whether the destination is the repository `member`'s project already belongs to. */
  const staysInRepository = Effect.fn("ThreadProjectMove.staysInRepository")(function* (
    member: OrchestrationV2ThreadShell,
    target: Project,
  ) {
    if (member.projectId === target.id) return true;
    const source = yield* projects
      .getById(member.projectId)
      .pipe(Effect.mapError(fail("无法读取会话所属的项目。")));
    return yield* sameRepository(Option.getOrUndefined(source), target);
  });

  /** Whether a worktree of `member` is still a worktree of the destination's repository. */
  const keepsWorktree = Effect.fn("ThreadProjectMove.keepsWorktree")(function* (
    member: OrchestrationV2ThreadShell,
    target: Project,
  ) {
    if (member.worktreePath === null) return false;
    return yield* staysInRepository(member, target);
  });

  const move: ThreadProjectMove["Service"]["move"] = Effect.fn("ThreadProjectMove.move")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({ "thread.id": input.threadId });
      const thread = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(fail("无法读取会话。")));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* refuse("thread-unavailable", "会话不可用，已归档或已删除的会话不能移动。");
      }
      if (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true) {
        return yield* refuse("subagent-thread", "子代理和侧聊会话跟着主会话走，不能单独移动。");
      }
      const target = Option.getOrUndefined(
        yield* projects.getById(input.projectId).pipe(Effect.mapError(fail("无法读取目标项目。"))),
      );
      if (target === undefined || target.archivedAt != null) {
        return yield* refuse("target-unavailable", "目标项目不可用。");
      }
      const isDirectory = yield* fileSystem.stat(target.workspaceRoot).pipe(
        Effect.map((stat) => stat.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
      if (!isDirectory) {
        return yield* refuse("target-missing", `目标项目的目录不存在：${target.workspaceRoot}`);
      }

      const attached = yield* attachedThreads(thread);
      const family = [thread, ...attached];
      // A dispatched task's lease keeps the thread bound to the repository it was dispatched for.
      const leased = new Set(
        (yield* fleet.subtaskLeases()).flatMap((lease) => (lease.lost ? [] : [lease.threadId])),
      );
      if (family.some((member) => leased.has(member.id))) {
        const leasedMember = family.find((member) => leased.has(member.id));
        return yield* refuse(
          "lease-active",
          "这个会话正在执行派发的任务，任务结束前不能移动。",
          leasedMember?.title,
        );
      }
      for (const member of family) {
        const records = yield* threads
          .getThreadRecords(member.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
          .pipe(Effect.mapError(fail(`无法读取「${member.title}」。`)));
        if (threadHasUnfinishedWork(records)) {
          return yield* refuse(
            "running",
            `「${member.title}」仍在工作。请先结束或停止它。`,
            member.title,
          );
        }
      }

      const dispatchMove = Effect.fn("ThreadProjectMove.dispatchMove")(function* (
        member: OrchestrationV2ThreadShell,
        expected: Pick<ThreadMoveProjectInput, "expectedProjectId" | "expectedWorktreePath">,
      ) {
        yield* threads
          .dispatch({
            type: "thread.project.move",
            commandId: CommandId.make(`thread-project-move:${yield* randomId}`),
            threadId: member.id,
            projectId: target.id,
            worktreePath: (yield* keepsWorktree(member, target)) ? member.worktreePath : null,
            keepsBranch: yield* staysInRepository(member, target),
            expectedProjectId: expected.expectedProjectId ?? member.projectId,
            expectedWorktreePath:
              expected.expectedWorktreePath === undefined
                ? member.worktreePath
                : expected.expectedWorktreePath,
          })
          .pipe(
            Effect.mapError(moveFailure(`无法移动「${member.title}」。请重试。`, member.title)),
          );
      });

      // The thread first: everything that can refuse the move refuses it before any thread moves.
      // A thread already in the destination is what a retry finds after the first run failed
      // part way; it only has the rest to finish.
      if (thread.projectId !== target.id) {
        yield* Effect.uninterruptible(dispatchMove(thread, input));
      }
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          for (const member of attached) {
            if (member.projectId === target.id) continue;
            yield* dispatchMove(member, {}).pipe(
              Effect.mapError(
                (error) =>
                  new ThreadProjectMoveError({
                    reason: `会话已移动，但「${member.title}」没能一起移动：${error.reason}请重试同一个移动。`,
                    code: error.code ?? "failed",
                    threadTitle: member.title,
                    partial: true,
                    cause: error,
                  }),
              ),
            );
          }
          yield* scheduledTasks
            .moveThreadTasks({ threadIds: family.map((member) => member.id), projectId: target.id })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadProjectMoveError({
                    reason: "会话已移动，但它的定时任务没能一起移动。请重试同一个移动。",
                    code: "scheduled-tasks",
                    partial: true,
                    cause,
                  }),
              ),
            );
        }),
      );

      return {
        projectId: target.id,
        cwd:
          thread.worktreePath !== null && (yield* keepsWorktree(thread, target))
            ? thread.worktreePath
            : target.workspaceRoot,
      };
    },
  );

  return ThreadProjectMove.of({ move });
});

export const layer = Layer.effect(ThreadProjectMove, make);
