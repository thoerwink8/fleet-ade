import { isListedThreadLineage, type ProjectId } from "@t3tools/contracts";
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

// Reasons come from the server's own refusals (ThreadProjectMove.ts, Orchestrator.ts refuseProjectMove).
const REFUSALS: ReadonlyArray<{
  readonly match: RegExp;
  readonly describe: (message: string) => string;
}> = [
  {
    match: /仍在工作|还在保存检查点/,
    describe: (message) => {
      const name = /「(.+?)」仍在工作/.exec(message)?.[1];
      return `${name === undefined ? "会话" : `子会话「${name}」`}还在运行，或还在保存文件快照。等它结束，或先停止它，再挪。`;
    },
  },
  { match: /正在回退/, describe: () => "会话正在回退。等回退结束再挪。" },
  {
    match: /目标项目的目录不存在/,
    describe: () => "目标项目的目录在这台电脑上找不到，没法挪过去。先恢复目录，或换一个项目。",
  },
  {
    match: /派发的任务/,
    describe: () => "这个会话正在执行派发的任务，任务结束前不能挪。",
  },
  {
    match: /子代理和侧聊会话跟着主会话走/,
    describe: () => "子代理和侧聊会话跟着主会话走，不能单独挪。",
  },
  {
    match: /在此期间变了/,
    describe: () => "会话的项目或工作树刚刚变了。重新打开菜单再试。",
  },
  { match: /已经在这个项目里/, describe: () => "会话已经在这个项目里。" },
  {
    match: /已归档的会话|已归档或已删除/,
    describe: () => "已归档或已删除的会话不能挪到其他项目。先取消归档。",
  },
  {
    match: /目标项目不可用/,
    describe: () => "目标项目已归档或已删除。换一个项目再试。",
  },
];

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
  const partialChild = /没能一起移动：([\s\S]*)$/.exec(message);
  if (/定时任务没能一起移动/.test(message) || partialChild !== null) {
    const child = /「(.+?)」没能一起移动/.exec(message)?.[1];
    const reason = partialChild === null ? undefined : describeKnownRefusal(partialChild[1] ?? "");
    const what = child === undefined ? "它的定时任务" : `子会话「${child}」`;
    return {
      title: "会话没有挪完",
      description: `会话已经挪过去了，但${what}没一起挪。${reason === undefined ? "" : `${reason}`}${RETRY}`,
      partial: true,
    };
  }
  return {
    title: "无法挪动会话",
    description: describeKnownRefusal(message) ?? "会话没有挪动。请重试。",
    partial: false,
  };
}

function describeKnownRefusal(message: string): string | undefined {
  return REFUSALS.find((refusal) => refusal.match.test(message))?.describe(message);
}
