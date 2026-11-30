import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CornerLeftUpIcon, GitForkIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import {
  useHiddenThreadKeys,
  useThreadProjection,
  useThreadRelationshipShells,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { resolveThreadHeaderRelations } from "./threadHeaderRelations.logic";

/**
 * The header's 会话关系 button: the way back from a fork, and the merge into it, where a phone
 * header can reach them. It shows only on a fork.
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
  const navigate = useNavigate();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const [merging, setMerging] = useState(false);
  const errorToastId = useRef<string | null>(null);
  const relations = resolveThreadHeaderRelations({
    projection,
    isHidden: (id) => hiddenKeys.has(threadKey({ environmentId, threadId: id })),
    titleOf: (id) => shells.find((shell) => shell.id === id)?.title,
    merging,
  });
  if (relations === null) return null;
  const { parent, merge } = relations;

  const openThread = (id: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, id)),
    });
  };
  const runMerge = async () => {
    if (merge.runId === null || merge.disabled) return;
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
      </MenuPopup>
    </Menu>
  );
}
