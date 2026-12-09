import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useClientSettings } from "../../hooks/useSettings";
import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { countWithHeldActions } from "./botHeldActions.logic";
import { useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { resolveThreadDetailsVisibility } from "./threadDetailsItems";
import { useBackgroundWork } from "./useBackgroundWork";

/** Opens the overview, scrolled to the 后台任务 section when that section is shown. */
export function openBackgroundTasks(
  threadRef: ScopedThreadRef,
  presentation: ThreadPanelPresentation,
  sectionShown: boolean,
): void {
  if (sectionShown) {
    useBackgroundTaskDetailStore.getState().requestReveal(scopedThreadKey(threadRef));
  }
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, presentation, true);
}

/**
 * A commander session's header count, "N 运行中 · M 等你处理". It reads the same rows as the
 * 后台任务 heading (one derivation, the live child-summary subscription), and opens the overview
 * at that section: the inline card gets it scrolled into view and focused; in a narrow window
 * the drawer opens first.
 */
export function ThreadHeaderTasks(props: {
  readonly threadRef: ScopedThreadRef;
  readonly presentation: ThreadPanelPresentation;
  /** The bot's held actions waiting on you; they count as 等你处理 beside the child rows. */
  readonly heldActionCount?: number;
}): ReactNode {
  const { threadRef, presentation, heldActionCount = 0 } = props;
  const { counts: workCounts } = useBackgroundWork(threadRef.environmentId, threadRef.threadId);
  const counts = countWithHeldActions(workCounts, heldActionCount);
  // A hidden section cannot answer a request to reveal it, so none is made.
  const sectionShown = useClientSettings(
    (settings) => resolveThreadDetailsVisibility(settings).tasks,
  );
  const idle = counts.running === 0 && counts.attention === 0;
  const text = `${counts.running} 运行中 · ${counts.attention} 等你处理`;
  const open = () => openBackgroundTasks(threadRef, presentation, sectionShown);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0" />}>
        <Button
          type="button"
          variant="muted"
          size="xs"
          data-thread-header-tasks
          data-idle={idle ? "" : undefined}
          aria-label={`${text}，打开后台任务`}
          className="[-webkit-app-region:no-drag]"
          onClick={open}
        >
          <span className="tabular-nums">{counts.running} 运行中</span>
          <span
            className={cn(
              "tabular-nums",
              counts.attention > 0 && "text-warning-foreground",
              // A phone header keeps the running count; the waiting count shows once it is not 0.
              counts.attention === 0 && "max-sm:hidden",
            )}
          >
            {" · "}
            {counts.attention} 等你处理
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipPopup side="bottom">{text}，点开看后台任务</TooltipPopup>
    </Tooltip>
  );
}
