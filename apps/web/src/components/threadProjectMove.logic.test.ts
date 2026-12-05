import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeThreadMoveFailure,
  threadMoveTargets,
  threadMoveUnbindsWorktree,
} from "./threadProjectMove.logic";

const env = EnvironmentId.make("env-a");
const otherEnv = EnvironmentId.make("env-b");

const project = (
  id: string,
  title: string,
  extra: { environmentId?: EnvironmentId; archivedAt?: string | null; workspaceRoot?: string } = {},
) => ({
  environmentId: extra.environmentId ?? env,
  id: ProjectId.make(id),
  title,
  workspaceRoot: extra.workspaceRoot ?? `/work/${id}`,
  archivedAt: extra.archivedAt ?? null,
});

const thread = {
  environmentId: env,
  projectId: ProjectId.make("p-current"),
  archivedAt: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("t1"),
  },
};

const eligible = {
  thread,
  scratchWorkspaceRoot: "/scratch",
  supported: true,
  permitted: true,
};

describe("threadMoveTargets", () => {
  const projects = [
    project("p-current", "current"),
    project("p-web", "web"),
    project("p-api", "api"),
    project("p-old", "old", { archivedAt: "2026-01-01T00:00:00Z" }),
    project("p-remote", "remote", { environmentId: otherEnv }),
    project("p-scratch", "无项目", { workspaceRoot: "/scratch" }),
  ];

  it("lists the other live projects of the same computer, sorted by title", () => {
    expect(threadMoveTargets({ ...eligible, projects }).map((target) => target.projectId)).toEqual([
      "p-api",
      "p-web",
    ]);
  });

  it("tells same-titled projects apart by their folder", () => {
    const targets = threadMoveTargets({
      ...eligible,
      projects: [project("p-1", "app"), project("p-2", "app"), project("p-3", "solo")],
    });
    expect(targets.map((target) => [target.label, target.detail])).toEqual([
      ["app", "/work/p-1"],
      ["app", "/work/p-2"],
      ["solo", undefined],
    ]);
  });

  it.each([
    ["the server cannot move threads", { supported: false }],
    ["the connection may not operate", { permitted: false }],
    ["the thread is archived", { thread: { ...thread, archivedAt: "2026-01-01T00:00:00Z" } }],
    [
      "the thread is a subagent",
      {
        thread: {
          ...thread,
          lineage: { ...thread.lineage, relationshipToParent: "subagent" as const },
        },
      },
    ],
    [
      "the thread is a side chat",
      { thread: { ...thread, lineage: { ...thread.lineage, sideChat: true } } },
    ],
  ])("has no targets when %s", (_name, override) => {
    expect(threadMoveTargets({ ...eligible, ...override, projects })).toEqual([]);
  });
});

describe("threadMoveUnbindsWorktree", () => {
  const identity = (canonicalKey: string) => ({
    canonicalKey,
    locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: canonicalKey },
  });
  const source = { workspaceRoot: "/work/a", repositoryIdentity: identity("github.com/o/a") };
  const withWorktree = { worktreePath: "/work/a-wt" };

  it("asks only for a worktree moving to another repository", () => {
    const sameRepo = { workspaceRoot: "/work/a2", repositoryIdentity: identity("github.com/o/a") };
    const otherRepo = { workspaceRoot: "/work/b", repositoryIdentity: identity("github.com/o/b") };
    expect(threadMoveUnbindsWorktree({ thread: withWorktree, source, target: sameRepo })).toBe(
      false,
    );
    expect(threadMoveUnbindsWorktree({ thread: withWorktree, source, target: otherRepo })).toBe(
      true,
    );
    expect(
      threadMoveUnbindsWorktree({ thread: { worktreePath: null }, source, target: otherRepo }),
    ).toBe(false);
  });

  it("asks when the repositories cannot be compared", () => {
    expect(
      threadMoveUnbindsWorktree({
        thread: withWorktree,
        source,
        target: { workspaceRoot: "/work/c", repositoryIdentity: null },
      }),
    ).toBe(true);
    expect(
      threadMoveUnbindsWorktree({
        thread: withWorktree,
        source: null,
        target: { workspaceRoot: "/work/c", repositoryIdentity: identity("github.com/o/a") },
      }),
    ).toBe(true);
  });

  it("does not ask when both projects are the same folder", () => {
    expect(
      threadMoveUnbindsWorktree({
        thread: withWorktree,
        source: { workspaceRoot: "/work/a", repositoryIdentity: null },
        target: { workspaceRoot: "/work/a", repositoryIdentity: null },
      }),
    ).toBe(false);
  });
});

// The refusal texts are the server's own: ThreadProjectMove.ts and Orchestrator.ts refuseProjectMove.
describe("describeThreadMoveFailure", () => {
  const failure = (message: string) => ({ _tag: "OrchestrationDispatchCommandError", message });

  it.each([
    ["「修复登录」仍在工作。请先结束或停止它。", "子会话「修复登录」还在运行"],
    ["会话仍在工作，或还在保存检查点。请等它结束或先停止它。", "会话还在运行，或还在保存文件快照"],
    ["会话正在回退。请等回退结束再移动。", "会话正在回退"],
    ["目标项目的目录不存在：/work/gone", "目标项目的目录在这台电脑上找不到"],
    ["已归档的会话不能移到其他项目。", "已归档或已删除的会话不能挪到其他项目"],
    ["会话不可用，已归档或已删除的会话不能移动。", "已归档或已删除的会话不能挪到其他项目"],
    ["目标项目不可用。", "目标项目已归档或已删除"],
    ["这个会话正在执行派发的任务，任务结束前不能移动。", "正在执行派发的任务"],
    ["会话的项目或工作树在此期间变了。请重试。", "刚刚变了"],
    ["子代理和侧聊会话跟着主会话走，不能单独移动。", "不能单独挪"],
    ["会话已经在这个项目里。", "已经在这个项目里"],
  ])("explains %s", (message, expected) => {
    const notice = describeThreadMoveFailure(failure(message));
    expect(notice.description).toContain(expected);
    expect(notice).toMatchObject({ title: "无法挪动会话", partial: false });
    expect(notice.description).not.toContain("移动");
    expect(notice.description).not.toContain("/work/gone");
  });

  it("keeps a partly finished move retryable and says what was left", () => {
    const child = describeThreadMoveFailure(
      failure(
        "会话已移动，但「修复登录」没能一起移动：「修复登录」仍在工作。请先结束或停止它。请重试同一个移动。",
      ),
    );
    expect(child).toMatchObject({ title: "会话没有挪完", partial: true });
    expect(child.description).toContain("子会话「修复登录」没一起挪");
    expect(child.description).toContain("还在运行");
    expect(child.description).toContain("再选一次同一个项目");

    const tasks = describeThreadMoveFailure(
      failure("会话已移动，但它的定时任务没能一起移动。请重试同一个移动。"),
    );
    expect(tasks).toMatchObject({ title: "会话没有挪完", partial: true });
    expect(tasks.description).toContain("它的定时任务没一起挪");
  });

  it("maps authorization and connection failures, and hides anything unknown", () => {
    expect(
      describeThreadMoveFailure({
        _tag: "EnvironmentAuthorizationError",
        message: "Missing scope orchestration:operate",
      }).description,
    ).toBe("此连接无法修改会话。");
    expect(describeThreadMoveFailure(new Error("Socket is not connected")).description).toContain(
      "连接断了",
    );
    const unknown = describeThreadMoveFailure(failure("SQLITE_BUSY: database is locked"));
    expect(unknown.description).toBe("会话没有挪动。请重试。");
    expect(unknown.partial).toBe(false);
  });
});
