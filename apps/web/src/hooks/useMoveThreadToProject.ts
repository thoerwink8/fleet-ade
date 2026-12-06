import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import {
  threadMoveTargets,
  threadMoveUnbindsWorktree,
  describeThreadMoveFailure,
  type ThreadMoveTarget,
} from "../components/threadProjectMove.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadMoveUnbindConfirmCopy } from "../lib/threadConfirmCopy";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readEnvironmentSupportsThreadProjectMoves,
  readProject,
  readProjects,
  readThreadShell,
} from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { environmentServerConfigsAtom } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/** The targets for a thread right now: empty when the computer or this connection cannot move it. */
export function readThreadMoveTargets(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "archivedAt" | "lineage">,
): ReadonlyArray<ThreadMoveTarget> {
  return threadMoveTargets({
    thread,
    projects: readProjects(),
    scratchWorkspaceRoot: appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(thread.environmentId)?.scratchWorkspaceRoot,
    supported: readEnvironmentSupportsThreadProjectMoves(thread.environmentId),
    permitted:
      appAtomRegistry.get(projectEnvironment.moveThread.permissionAtom(thread.environmentId)) ===
      true,
  });
}

/** Moves a thread to another project of its computer, asking first when its worktree would unbind. */
export function useMoveThreadToProject() {
  const moveThread = useAtomCommand(projectEnvironment.moveThread, { reportFailure: false });
  const showFailure = (title: string, description: string, retry?: () => void) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description,
        ...(retry ? { actionProps: { children: "重试", onClick: retry } } : {}),
      }),
    );
  const move = async (
    threadRef: ScopedThreadRef,
    projectId: ProjectId,
    knownThread?: EnvironmentThreadShell,
  ): Promise<boolean> => {
    const thread = knownThread ?? readThreadShell(threadRef);
    const target = readProject({ environmentId: threadRef.environmentId, projectId });
    if (thread === null || target === null) {
      const notice = describeThreadMoveFailure({
        _tag: "ThreadMoveProjectError",
        code: "target-unavailable",
      });
      showFailure(notice.title, notice.description);
      return false;
    }
    const source = readProject({
      environmentId: threadRef.environmentId,
      projectId: thread.projectId,
    });
    if (threadMoveUnbindsWorktree({ thread, source, target })) {
      const copy = threadMoveUnbindConfirmCopy(thread.title, target.title);
      const confirmed = await readLocalApi()?.dialogs.confirm(copy.message, copy.options);
      if (!confirmed) return false;
    }
    const result = await moveThread({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        projectId,
        expectedProjectId: thread.projectId,
        expectedWorktreePath: thread.worktreePath,
      },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: `已挪到「${target.title}」`,
        description: thread.title,
      });
      return true;
    }
    if (isAtomCommandInterrupted(result)) return false;
    const notice = describeThreadMoveFailure(squashAtomCommandFailure(result));
    // A partly done move left the thread in the target; the same call finishes the rest.
    showFailure(
      notice.title,
      notice.description,
      notice.partial ? () => void move(threadRef, projectId) : undefined,
    );
    return false;
  };
  return move;
}
