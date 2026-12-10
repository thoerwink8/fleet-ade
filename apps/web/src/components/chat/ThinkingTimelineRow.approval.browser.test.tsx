import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { TimelineRowActivityCtx, TimelineRowCtx } from "./timelineRowContext";
import { ThinkingTimelineRow } from "./TimelineWorkGroupRows";

const STARTED = "2026-03-17T19:12:28.000Z";

function ui(pending: number, heardFromAgent: boolean) {
  const shared = {
    pendingApprovals: new Map(Array.from({ length: pending }, (_, i) => [`r${i}`, {}])),
    onToggleWorkGroup: () => {},
  } as never;
  const activity = {
    isCompacting: false,
    isPreparingWorktree: false,
    liveAnswerPreview: null,
    providerStartingLabel: null,
    turnStartedAt: STARTED,
  } as never;
  return (
    <TimelineRowCtx.Provider value={shared}>
      <TimelineRowActivityCtx.Provider value={activity}>
        <ThinkingTimelineRow
          row={
            {
              kind: "thinking",
              id: "live",
              createdAt: STARTED,
              silenceSince: STARTED,
              heardFromAgent,
              groupId: "g1",
              runId: null,
              expanded: false,
            } as never
          }
        />
      </TimelineRowActivityCtx.Provider>
    </TimelineRowCtx.Provider>
  );
}

function probe(container: HTMLElement) {
  const svg = container.querySelector("svg");
  return {
    svgFound: svg !== null,
    animatedDots: container.querySelectorAll("circle.live-dot-ring, circle.live-dot-pulse").length,
    dots: container.querySelectorAll("circle").length,
    observed: container.querySelectorAll('[style*="--visible-animation-state"]').length,
  };
}

describe("the live row icon while an approval waits", () => {
  it("animates the dots when nothing is pending", async () => {
    await using screen = await render(ui(0, true), { router: false });
    await vi.waitFor(() => expect(probe(screen.container).svgFound).toBe(true));
    expect(probe(screen.container).animatedDots).toBeGreaterThan(0);
    await vi.waitFor(() => expect(probe(screen.container).observed).toBe(1));
  });

  it.each([true, false])(
    "shows a still dot grid when an approval is pending (heardFromAgent=%s)",
    async (heardFromAgent) => {
      await using screen = await render(ui(1, heardFromAgent), { router: false });
      await vi.waitFor(() => expect(probe(screen.container).svgFound).toBe(true));
      const result = probe(screen.container);
      expect(result.dots).toBe(9);
      expect(result.animatedDots).toBe(0);
      expect(result.observed).toBe(0);
    },
  );
});
