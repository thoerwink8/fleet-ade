import {
  isListedThreadLineage,
  type ProjectId,
  type ThreadMoveProjectFailureCode,
} from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { isTransportConnectionErrorMessage } from "@t3tools/client-runtime/errors";

export interface ThreadMoveTarget {
  readonly projectId: ProjectId;
  readonly label: string;
  /** Set only when another project shares the label, so rows stay apart. */
  readonly detail: string | undefined;
}

type MovableThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "archivedAt" | "lineage"
>;
type TargetProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "archivedAt"
>;

/**
 * Projects a thread can move to: the other projects of its own computer. Subagents, side chats
 * and archived threads have none, and neither do servers or sessions that cannot move threads.
 */
export function threadMoveTargets(input: {
  readonly thread: MovableThread;
  readonly projects: ReadonlyArray<TargetProject>;
  readonly scratchWorkspaceRoot: string | null | undefined;
  readonly supported: boolean;
  readonly permitted: boolean;
}): ReadonlyArray<ThreadMoveTarget> {
  const { thread } = input;
  if (
    !input.supported ||
    !input.permitted ||
    thread.archivedAt != null ||
    !isListedThreadLineage(thread.lineage)
  ) {
    return [];
  }
  const candidates = input.projects
    .filter(
      (project) =>
        project.environmentId === thread.environmentId &&
        project.id !== thread.projectId &&
        project.archivedAt == null &&
        !isScratchProject(project, input.scratchWorkspaceRoot),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const titleCounts = new Map<string, number>();
  for (const project of input.projects) {
    if (project.environmentId !== thread.environmentId || project.archivedAt != null) continue;
    titleCounts.set(project.title, (titleCounts.get(project.title) ?? 0) + 1);
  }
  return candidates.map((project) => ({
    projectId: project.id,
    label: project.title,
    detail: (titleCounts.get(project.title) ?? 0) > 1 ? project.workspaceRoot : undefined,
  }));
}

/**
 * Only a move to another repository unbinds a worktree. When the client cannot tell the
 * repositories are the same, it asks, as the server treats them as different.
 */
export function threadMoveUnbindsWorktree(input: {
  readonly thread: Pick<EnvironmentThreadShell, "worktreePath">;
  readonly source: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity"> | null;
  readonly target: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">;
}): boolean {
  if (input.thread.worktreePath === null) return false;
  const { source, target } = input;
  if (source === null) return true;
  if (source.workspaceRoot === target.workspaceRoot) return false;
  const from = source.repositoryIdentity?.canonicalKey;
  const to = target.repositoryIdentity?.canonicalKey;
  return !(from && to && from === to);
}

export interface ThreadMoveFailureNotice {
  readonly title: string;
  readonly description: string;
  /** The thread already moved; choosing the same project again finishes the rest. */
  readonly partial: boolean;
}

const RETRY = "再选一次同一个项目，就会接着挪。";

const REFUSALS: Record<ThreadMoveProjectFailureCode, string> = {
  running: "会话还在运行，或还在保存文件快照。等它结束，或先停止它，再挪。",
  "awaiting-checkpoint": "会话还在保存文件快照。等它结束再挪。",
  "rollback-in-progress": "会话正在回退。等回退结束再挪。",
  "target-missing": "目标项目的目录在这台电脑上找不到，没法挪过去。先恢复目录，或换一个项目。",
  "lease-active": "这个会话正在执行派发的任务，任务结束前不能挪。",
  "subagent-thread": "子代理和侧聊会话跟着主会话走，不能单独挪。",
  "expected-mismatch": "会话的项目或工作树刚刚变了。重新打开菜单再试。",
  "already-there": "会话已经在这个项目里。",
  "thread-unavailable": "已归档或已删除的会话不能挪到其他项目。先取消归档。",
  "target-unavailable": "目标项目已归档或已删除。换一个项目再试。",
  "scheduled-tasks": "",
  failed: "会话没有挪动。请重试。",
};

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : "";
  }
  return "";
}

/** Chinese notice for a failed move. Raw server text is never shown as is. */
export function describeThreadMoveFailure(error: unknown): ThreadMoveFailureNotice {
  const message = messageOf(error);
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined;
  if (tag === "EnvironmentAuthorizationError") {
    return {
      title: "无法挪动会话",
      description: "此连接无法修改会话。",
      partial: false,
    };
  }
  if (isTransportConnectionErrorMessage(message)) {
    return {
      title: "无法挪动会话",
      description: "和这台电脑的连接断了，会话没有挪动。恢复连接后再试。",
      partial: false,
    };
  }
  if (
    tag === "ThreadMoveProjectError" &&
    typeof error === "object" &&
    error !== null &&
    "code" in error
  ) {
    const code = error.code;
    const reason =
      typeof code === "string" && Object.hasOwn(REFUSALS, code)
        ? REFUSALS[code as ThreadMoveProjectFailureCode]
        : undefined;
    const partial = "partial" in error && error.partial === true;
    const child =
      "threadTitle" in error && typeof error.threadTitle === "string"
        ? error.threadTitle
        : undefined;
    if (partial) {
      const what =
        code === "scheduled-tasks"
          ? "它的定时任务"
          : child === undefined
            ? "子会话"
            : `子会话「${child}」`;
      return {
        title: "会话没有挪完",
        description: `会话已经挪过去了，但${what}没一起挪。${reason && code !== "failed" ? reason : ""}${RETRY}`,
        partial: true,
      };
    }
    return {
      title: "无法挪动会话",
      description: reason || "会话没有挪动。请重试。",
      partial: false,
    };
  }
  return { title: "无法挪动会话", description: "会话没有挪动。请重试。", partial: false };
}
