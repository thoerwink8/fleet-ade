import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { XIcon } from "lucide-react";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle } from "../ui/popover";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { selectOpenDetailRow, useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { ThreadDetailsOverlayFrame, useDetailCoversOverview } from "./ThreadDetailsOverlay";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useChatCanvas } from "./ChatCanvasContext";
import { resolveThreadDetailsCardDensity } from "./threadDetailsCardLayout";
import { observeResize } from "../../lib/observeResize";

export function ThreadDetailsCard({
  threadRef,
  handle,
  contentKey,
  onContextMenu,
  children,
}: {
  threadRef: ScopedThreadRef;
  anchor: RefObject<Element | null>;
  handle: ReturnType<typeof PopoverCreateHandle>;
  /** Changes when the set of rendered items changes, so cached heights are measured again. */
  contentKey: string;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  children: (density: "full" | "compact" | "essential") => ReactNode;
}) {
  const detailsArea = workspaceAreaProps("details", 3, "会话详情");
  const canvas = useChatCanvas();
  const preferredPlacement = canvas?.preferredDetailsCard ?? null;
  const placement = canvas?.detailsCardPlacement ?? null;
  const mode = placement ? "inline" : "popover";
  const topInset = canvas?.detailsCardTopInset ?? 0;
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const measurementKey = `${threadRef.environmentId}:${threadRef.threadId}:${preferredPlacement?.width ?? "popup"}:${contentKey}`;
  const [measurements, setMeasurements] = useState({
    key: measurementKey,
    heights: { full: 0, compact: 0 },
  });
  const contentHeights =
    measurements.key === measurementKey ? measurements.heights : { full: 0, compact: 0 };
  const height = placement?.height ?? Math.max(0, (canvas?.container.height ?? 0) - 52);
  const density = resolveThreadDetailsCardDensity(height, contentHeights);
  const measureDetailsCard = canvas?.measureDetailsCard;
  const cardWidth = preferredPlacement?.width;
  const threadKey = scopedThreadKey(threadRef);
  const drawerOpen = mode === "popover" && popoverOpen;
  // The drawer hands focus back to whatever had it before the drawer opened, whichever control or
  // shortcut opened it, so the last focused element is remembered while the drawer is closed.
  const openerRef = useRef<HTMLElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers the element focused before the drawer opens, a document-level focusin listener
  useEffect(() => {
    if (drawerOpen) return;
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) openerRef.current = event.target;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [drawerOpen]);
  const detailOpen = useBackgroundTaskDetailStore(
    (state) => selectOpenDetailRow(threadKey)(state) !== null,
  );
  const overview = mode === "inline" ? "card" : "drawer";
  const detailCovers = useDetailCoversOverview(threadRef, overview);
  // The one place an open overview or detail moves across a mode change. A detail keeps the
  // overview open in the new mode (drawer to card, card to drawer); without one the drawer is
  // dropped and never opens unasked. An overview that is not showing leaves no detail behind.
  const modeRef = useRef(mode);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- carries the open overview and detail across a mode change of the derived card presentation
  useLayoutEffect(() => {
    const store = useRightPanelStore.getState();
    const previous = modeRef.current;
    modeRef.current = mode;
    if (previous !== mode) {
      if (mode === "inline" && popoverOpen) {
        if (detailOpen) store.setThreadPanelOpen(threadRef, "inline", true);
        store.setThreadPanelOpen(threadRef, "popover", false);
      } else if (mode === "popover" && inlineOpen && detailOpen) {
        store.setThreadPanelOpen(threadRef, "popover", true);
      }
    } else {
      if (mode === "inline" && popoverOpen) store.setThreadPanelOpen(threadRef, "popover", false);
      const showing = mode === "inline" ? inlineOpen : popoverOpen;
      if (!showing) useBackgroundTaskDetailStore.getState().close(threadKey);
    }
    // A header-count request lives one commit: the section's layout effect runs first and takes it
    // if it can; what is left is dropped, so no later mount takes the focus. The open drawer is the
    // exception, its content mounts one commit later; closing it or a mode change drops the request.
    const details = useBackgroundTaskDetailStore.getState();
    if (
      details.reveal !== null &&
      (details.reveal !== threadKey || !(mode === "popover" && popoverOpen))
    ) {
      details.clearReveal();
    }
  }, [mode, inlineOpen, popoverOpen, detailOpen, threadRef, threadKey]);
  // Switching sessions drops the open detail, with the card kept mounted across the switch.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a detail never outlives its session: leaving drops the open row from the detail store
  useLayoutEffect(
    () => () => useBackgroundTaskDetailStore.getState().close(threadKey),
    [threadKey],
  );
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  const { environmentId, threadId } = threadRef;
  // Re-measures when the density or measurement key changes, so each density's
  // height is measured once it renders.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the card's DOM height via ResizeObserver and reports it to the canvas
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element || density === "essential") return;
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-card]");
      const next = element.offsetHeight + (frame ? frame.offsetHeight - frame.clientHeight : 0);
      // PR lists, servers, lineage, side chats and scheduled tasks scroll as they grow. Counting them
      // toward density would hide the section and workspace controls when the user asks to see more.
      const lists = element.querySelectorAll<HTMLElement>(
        "[data-thread-relationships-panel], [data-thread-side-chats-panel], [data-thread-details-pr-list], [data-changed-files], [data-child-pull-requests], [data-thread-details-scheduled-list], [data-thread-details-server-overflow]",
      );
      const fittingHeight =
        next - Array.from(lists).reduce((sum, list) => sum + list.offsetHeight, 0);
      setMeasurements((current) => {
        const heights = current.key === measurementKey ? current.heights : { full: 0, compact: 0 };
        return current.key === measurementKey && heights[density] === fittingHeight
          ? current
          : { key: measurementKey, heights: { ...heights, [density]: fittingHeight } };
      });
      // Only the laid-out DOM knows the full card height, and the canvas keeps preview
      // frames clear of it, so it is reported from this measure effect.
      if (density === "full" && cardWidth !== undefined) {
        measureDetailsCard?.({
          threadRef: { environmentId, threadId },
          width: cardWidth,
          fullContentHeight: next,
        });
      }
    };
    measure();
    return observeResize(element, measure);
  }, [
    contentElement,
    density,
    measurementKey,
    cardWidth,
    measureDetailsCard,
    environmentId,
    threadId,
  ]);
  const body = (
    <ScrollArea scrollFade className="min-h-0 flex-1">
      <div ref={setContentElement}>{children(density)}</div>
    </ScrollArea>
  );
  const card = (
    <div
      className={cn(
        "dropdown-surface isolate contain-paint grid max-h-full grid-rows-[minmax(0,1fr)] overflow-hidden rounded-xl",
      )}
      style={placement ? { maxHeight: height } : undefined}
      onContextMenu={onContextMenu}
      data-thread-details-card
      // Opening the panel puts focus here, not on its first action button: a button would show its
      // focus ring and tooltip over the section below it, and Enter would run it. Tab still
      // reaches every button.
      data-workspace-focus-default
      tabIndex={-1}
    >
      <ThreadDetailsOverlayFrame threadRef={threadRef} overview="card">
        {body}
      </ThreadDetailsOverlayFrame>
    </div>
  );
  return (
    <Popover
      handle={handle}
      open={drawerOpen}
      onOpenChange={(open, details) => {
        // This root only carries the header buttons (its triggers). It has no popup, so a press
        // anywhere else is not its to answer: the drawer's own dialog owns outside presses and Esc.
        if (details.reason !== "trigger-press") return;
        useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", open);
      }}
    >
      {placement && inlineOpen ? (
        <aside
          {...detailsArea}
          data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
          // Skip the return transition to avoid overlapping the rising preview.
          className={cn(
            "absolute z-20",
            topInset > 0 && "transition-[top] duration-150 ease-out motion-reduce:transition-none",
          )}
          style={{
            right: placement.right,
            top: placement.y,
            width: placement.width,
            maxHeight: height,
          }}
          data-density={density}
          data-thread-details-panel="inline"
        >
          {card}
        </aside>
      ) : null}
      {/* The narrow window's overview. The Popover above only keeps the header buttons that open
          it working; the drawer itself is the right-hand sheet the right panel uses. */}
      <Sheet
        open={drawerOpen}
        onOpenChange={(open, details) => {
          if (!open && details.reason === "escape-key" && detailCovers) {
            // Esc backs out of the full-screen detail first; the drawer stays.
            details.cancel();
            closeDetail(threadKey);
            return;
          }
          useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", open);
        }}
      >
        <SheetPopup
          transitionDurationMs={0}
          side="right"
          // Above the window's fixed header controls (z-50), which would cover the drawer's own header.
          layer="nested"
          showCloseButton={false}
          data-thread-details-panel="drawer"
          data-detail-open={detailCovers ? "" : undefined}
          data-density={density}
          onContextMenu={onContextMenu}
          finalFocus={() => (openerRef.current?.isConnected ? openerRef.current : true)}
          initialFocus={() => {
            // The header count asks for the 后台任务 section: the section takes the focus itself.
            return !(useBackgroundTaskDetailStore.getState().reveal === threadKey);
          }}
        >
          <ThreadDetailsOverlayFrame threadRef={threadRef} overview="drawer">
            <header className="ade-overview-drawer__head">
              <SheetTitle>会话详情</SheetTitle>
              <Button
                variant="ghost"
                size="xs"
                icon
                aria-label="关闭会话详情"
                data-thread-details-drawer-close
                onClick={() =>
                  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false)
                }
              >
                <XIcon />
              </Button>
            </header>
            {drawerOpen ? (
              <div className="ade-overview-drawer__body" data-thread-details-card>
                {body}
              </div>
            ) : null}
          </ThreadDetailsOverlayFrame>
        </SheetPopup>
      </Sheet>
    </Popover>
  );
}

/** Closes the open detail; the 后台任务 section puts focus back on its row once it has closed. */
function closeDetail(threadKey: string) {
  useBackgroundTaskDetailStore.getState().close(threadKey);
}
