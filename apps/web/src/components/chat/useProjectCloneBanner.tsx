import { useStableCallback } from "../../hooks/useStableCallback";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { DownloadIcon } from "lucide-react";
import { withComposerBannerActionFailure } from "./composerBannerActionFailure";
import type { ComposerBannerActionFailure } from "./composerSendFailure.logic";
import {
  presentVersionControlError,
  projectCloneFailureDescription,
} from "../versionControlError.logic";
import { useRemoveClonedProject } from "../../hooks/useRemoveClonedProject";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useProjectClone } from "../../state/projectClones";
import {
  projectCloneDisplayName,
  projectCloneProgressSummary,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { dismissProjectFileCopy, useProjectFileCopy } from "../../lib/addProjectToMachine";
import { type ComposerBannerStackItem } from "./ComposerBannerStack";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
/**
 * A project still being cloned or copied into place: the composer banner with its cancel,
 * retry, and remove actions, and the reason sending waits until it is done.
 */
export function useProjectCloneBanner(
  activeProjectRef: ScopedProjectRef | null,
  controls: {
    readonly actionFailures: Readonly<Record<string, ComposerBannerActionFailure>>;
    readonly reportActionFailure: (id: string, failure: ComposerBannerActionFailure) => void;
    readonly dismissActionFailure: (id: string) => void;
  },
) {
  const activeProjectClone = useProjectClone(activeProjectRef);
  const cancelProjectClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryProjectClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const removeClonedProject = useRemoveClonedProject();
  const runProjectCloneAction = async (
    projectId: string,
    action: string,
    run: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<void> => {
    const id = `project-clone:${projectId}`;
    const { dismissActionFailure, reportActionFailure } = controls;
    dismissActionFailure(id);
    const result = await run();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const presentation = presentVersionControlError(squashAtomCommandFailure(result), action);
      reportActionFailure(id, {
        title: presentation.title,
        description: presentation.description,
        detail: presentation.detail,
      });
    }
  };
  const runProjectCloneActionStable = useStableCallback(runProjectCloneAction);
  const activeProjectFileCopy = useProjectFileCopy(activeProjectRef);
  const projectCloneSendBlockReason =
    activeProjectClone?.phase === "running"
      ? "正在克隆仓库"
      : activeProjectClone !== null && activeProjectClone.phase !== "done"
        ? "仓库尚未克隆"
        : activeProjectFileCopy?.phase === "copying"
          ? "正在复制文件"
          : null;
  const projectCloneBannerItem = (() => {
    if (activeProjectFileCopy?.phase === "failed" && activeProjectRef) {
      return {
        id: `project-file-copy:${activeProjectRef.projectId}`,
        variant: "error",
        icon: <DownloadIcon />,
        title: activeProjectFileCopy.title,
        description: activeProjectFileCopy.failures.join("\n"),
        onDismiss: () => dismissProjectFileCopy(activeProjectRef),
      };
    }
    if (!activeProjectClone || !activeProjectRef || activeProjectClone.phase === "done") {
      return null;
    }
    const name = projectCloneDisplayName(activeProjectClone);
    const { environmentId, projectId } = activeProjectRef;
    if (activeProjectClone.phase === "running") {
      return {
        id: `project-clone:${projectId}`,
        variant: "info",
        icon: <DownloadIcon />,
        title: `正在克隆 ${name}`,
        description: projectCloneProgressSummary(activeProjectClone),
        actions: (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void runProjectCloneActionStable(projectId, "取消克隆", () =>
                cancelProjectClone({ environmentId, input: { projectId } }),
              )
            }
          >
            取消
          </Button>
        ),
      };
    }
    const cancelled = activeProjectClone.phase === "cancelled";
    return {
      id: `project-clone:${projectId}`,
      variant: cancelled ? "warning" : "error",
      icon: <DownloadIcon />,
      title: cancelled ? `已取消克隆 ${name}` : `无法克隆 ${name}`,
      description: cancelled
        ? "重试即可重新获取仓库。"
        : projectCloneFailureDescription(activeProjectClone.failure, activeProjectClone.error),
      actions: (
        <>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void removeClonedProject({ environmentId, projectId })}
          >
            移除项目
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void runProjectCloneActionStable(projectId, "重试克隆", () =>
                retryProjectClone({ environmentId, input: { projectId } }),
              )
            }
          >
            重试
          </Button>
        </>
      ),
    };
  })() as ComposerBannerStackItem | null;
  const id = activeProjectRef ? `project-clone:${activeProjectRef.projectId}` : null;
  return {
    projectCloneBannerItem: projectCloneBannerItem
      ? withComposerBannerActionFailure(
          projectCloneBannerItem,
          id ? controls.actionFailures[id] : undefined,
          () => {
            if (id) controls.dismissActionFailure(id);
          },
        )
      : null,
    projectCloneSendBlockReason,
  };
}
