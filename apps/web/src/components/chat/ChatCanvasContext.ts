import { createContext, useContext } from "react";
import type { resolveChatCanvasLayout } from "./chatCanvasLayout";
import type { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";
import type { DetailColumnPlacement } from "./backgroundTaskDetail.logic";
import type { ScopedThreadRef } from "@t3tools/contracts";

/** The inline details card's measured full-density height at a card width. */
export interface DetailsCardMeasurement {
  readonly threadRef: ScopedThreadRef;
  readonly width: number;
  readonly fullContentHeight: number;
}

export interface TimelineReveal {
  /** Scrolls the timeline so the row with this id is visible. False when no such row is rendered. */
  readonly reveal: (rowId: string) => boolean;
}

export const ChatCanvasContext = createContext<{
  container: { width: number; height: number };
  lane: { padding: number; minChatWidth: number };
  layout: ReturnType<typeof resolveChatCanvasLayout>;
  registerTimeline: (element: HTMLElement | null) => void;
  timeline: TimelineReveal | null;
  registerTimelineReveal: (timeline: TimelineReveal | null) => void;
  measureDetailsCard: (measurement: DetailsCardMeasurement) => void;
  detailsCardTopInset: number;
  /** Where an inline card sits when nothing overlaps it; null when the canvas is too narrow. */
  preferredDetailsCard: ReturnType<typeof resolveThreadDetailsCardLayout>;
  /** Where the inline card sits now; null when it shows as a popover. */
  detailsCardPlacement: ReturnType<typeof resolveThreadDetailsCardLayout>;
  /** Where the 后台任务 detail column sits beside the inline card; null when it has no room. */
  detailColumnPlacement?: DetailColumnPlacement | null;
} | null>(null);

export const useChatCanvas = () => useContext(ChatCanvasContext);
