import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { canDetachThreadProviderSession } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, CornerLeftUpIcon, GitForkIcon, UnplugIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import {
  useHiddenThreadKeys,
  useThreadProjection,
  useThreadRelationshipShells,
} from "../../state/entities";
import { cn } from "~/lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { resolveThreadHeaderMenu } from "./threadHeaderRelations.logic";

/**
 * The header's 会话关系 button: the way back from a fork, the merge into it, the threads forked
 * from this one, and disconnecting the agent session, where a phone header can reach them. It
 * shows when any of those has something to offer.
 */
export function ThreadHeaderRelations(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ReactNode {
  const { environmentId, threadId } = props;
  const ref = scopeThreadRef(environmentId, threadId);
  const projection = useThreadProjection(ref)?.projection ?? null;
  const shells = useThreadRelationshipShells(ref);
  const hiddenKeys = useHiddenThreadKeys();
  const archived = useArchivedThreadSnapshots([environmentId]);
  const archivedShells =
    archived.snapshots.find((entry) => entry.environmentId === environmentId)?.snapshot.threads ??
    [];
  const [archivedOpen, setArchivedOpen] = useState(false);
  const navigate = useNavigate();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const [merging, setMerging] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const errorToastId = useRef<string | null>(null);
  const detachErrorToastId = useRef<string | null>(null);
  const relations = resolveThreadHeaderMenu({
    threadId,
    projection,
    shells,
    archivedShells,
    isHidden: (id) => hiddenKeys.has(threadKey({ environmentId, threadId: id })),
    titleOf: (id) => shells.find((shell) => shell.id === id)?.title,
    merging,
    canDetach: projection !== null && canDetachThreadProviderSession(projection),
    detaching,
  });
  if (relations === null) return null;
  const { parent, merge, forks, archivedForks, detach } = relations;

  const openThread = (id: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, id)),
    });
  };
  const runMerge = async () => {
    if (parent === null || merge === null || merge.runId === null || merge.disabled) return;
    if (errorToastId.current !== null) {
      toastManager.close(errorToastId.current);
      errorToastId.current = null;
    }
    setMerging(true);
    const result = await mergeBack({
      environmentId,
      input: { sourceThreadId: threadId, targetThreadId: parent.threadId, runId: merge.runId },
    });
    setMerging(false);
    if (result._tag === "Failure") {
      errorToastId.current = toastManager.add({ type: "error", title: "无法合并回去" });
      return;
    }
    openThread(parent.threadId);
  };

  const runDetach = async () => {
    if (detach === null || detach.disabled) return;
    if (detachErrorToastId.current !== null) {
      toastManager.close(detachErrorToastId.current);
      detachErrorToastId.current = null;
    }
    setDetaching(true);
    const result = await stopSession({ environmentId, input: { threadId } });
    setDetaching(false);
    if (result._tag === "Failure") {
      detachErrorToastId.current = toastManager.add({ type: "error", title: "无法断开智能体会话" });
    }
  };

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-thread-header-relations
                  aria-label="会话关系"
                  className="[-webkit-app-region:no-drag]"
                />
              }
            />
          }
        >
          <GitForkIcon aria-hidden className="size-3.5" />
          <span className="max-md:hidden">会话关系</span>
        </TooltipTrigger>
        <TooltipPopup side="bottom">会话关系</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
        {parent !== null && merge !== null ? (
          <>
            <MenuItem onClick={() => openThread(parent.threadId)}>
              <CornerLeftUpIcon aria-hidden className="size-3.5" />
              {parent.title === null ? "原会话" : `原会话：${parent.title}`}
            </MenuItem>
            <MenuItem disabled={merge.disabled} onClick={() => void runMerge()}>
              {merging ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <PullRequestGlyph.merged aria-hidden className="size-3.5" />
              )}
              合并回原会话
            </MenuItem>
            {/* Shown, not a tooltip: a phone has no hover to ask why the item is off. */}
            {merge.disabled ? (
              <p className="m-0 max-w-64 px-3 pb-2 text-xs text-muted-foreground">{merge.hint}</p>
            ) : null}
          </>
        ) : null}
        {forks.length > 0 || archivedForks.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>分叉</MenuGroupLabel>
            {forks.map((fork) => (
              <MenuItem key={fork.threadId} onClick={() => openThread(fork.threadId)}>
                <GitForkIcon aria-hidden className="size-3.5" />
                <span className="min-w-0 truncate">{fork.title}</span>
              </MenuItem>
            ))}
            {archivedForks.length > 0 ? (
              <>
                {/* Stays open on click: it unfolds the list in place instead of acting. */}
                <MenuItem
                  closeOnClick={false}
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((open) => !open)}
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3.5 transition-transform", archivedOpen && "rotate-90")}
                  />
                  已归档 {archivedForks.length}
                </MenuItem>
                {archivedOpen
                  ? archivedForks.map((fork) => (
                      <MenuItem
                        key={fork.threadId}
                        className="ml-4"
                        onClick={() => openThread(fork.threadId)}
                      >
                        <span className="min-w-0 truncate">{fork.title}</span>
                      </MenuItem>
                    ))
                  : null}
              </>
            ) : null}
          </MenuGroup>
        ) : null}
        {detach !== null ? (
          <>
            {parent !== null || forks.length > 0 || archivedForks.length > 0 ? (
              <MenuSeparator />
            ) : null}
            <MenuItem disabled={detach.disabled} onClick={() => void runDetach()}>
              {detaching ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <UnplugIcon aria-hidden className="size-3.5" />
              )}
              断开智能体会话
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
