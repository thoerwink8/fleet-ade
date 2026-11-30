import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext, useContext, useState, type ReactNode } from "react";

import { useChatCanvas } from "./ChatCanvasContext";
import { selectOpenDetailRow, useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { resolveDetailPresentation, type DetailPresentation } from "./backgroundTaskDetail.logic";

/**
 * Where the overview lives, and the element a covering detail is drawn into. The inline card and
 * the right drawer each mount one frame, so the detail has one place to go in either.
 */
interface ThreadDetailsOverlayValue {
  readonly host: HTMLElement | null;
  readonly overview: "card" | "drawer";
}

const ThreadDetailsOverlayContext = createContext<ThreadDetailsOverlayValue | null>(null);

export const useThreadDetailsOverlay = () => useContext(ThreadDetailsOverlayContext);

/**
 * The presentation the 后台任务 detail takes right now. The frame, the drawer and the section all
 * ask this one function, so they agree on whether the overview is covered.
 */
export function useDetailPresentation(overview: "card" | "drawer"): DetailPresentation {
  const canvas = useChatCanvas();
  return resolveDetailPresentation({
    overviewInline: overview === "card",
    columnFits: (canvas?.detailColumnPlacement ?? null) !== null,
  });
}

/** True while a detail covers the overview (merged or full screen) for this thread. */
export function useDetailCoversOverview(
  threadRef: ScopedThreadRef,
  overview: "card" | "drawer",
): boolean {
  const presentation = useDetailPresentation(overview);
  const open = useBackgroundTaskDetailStore(
    (state) => selectOpenDetailRow(scopedThreadKey(threadRef))(state) !== null,
  );
  return open && presentation !== "column";
}

/**
 * The overview's content with an overlay laid over it. The content stays mounted underneath, so
 * its scroll position survives opening and closing a detail; `inert` keeps keyboard and
 * assistive technology out of it while it is covered.
 */
export function ThreadDetailsOverlayFrame(props: {
  readonly threadRef: ScopedThreadRef;
  readonly overview: "card" | "drawer";
  readonly children: ReactNode;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const covered = useDetailCoversOverview(props.threadRef, props.overview);
  return (
    <ThreadDetailsOverlayContext value={{ host, overview: props.overview }}>
      <div className="ade-overview-frame" data-overview-frame={props.overview}>
        <div className="ade-overview-frame__content" inert={covered}>
          {props.children}
        </div>
        <div ref={setHost} className="ade-overview-frame__overlay" />
      </div>
    </ThreadDetailsOverlayContext>
  );
}
