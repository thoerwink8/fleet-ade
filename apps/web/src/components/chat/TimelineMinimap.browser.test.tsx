import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { TimelineMinimap } from "./TimelineMinimap";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

const items = [0, 1, 2].map(
  (index) =>
    ({
      id: `row-${index}`,
      userText: `message ${index}`,
      assistantText: null,
    }) as unknown as TimelineMinimapItem,
);

function renderMinimap(hitStripWidth: number) {
  return render(
    <TimelineMinimap
      hasPersistentGutter={false}
      hitStripWidth={hitStripWidth}
      currentIndex={0}
      atEnd={false}
      items={items}
      stripMap={new Map()}
      onWheel={() => {}}
      onSelect={() => {}}
    />,
  );
}

describe("TimelineMinimap", () => {
  it("draws nothing when no strip can be pressed", async () => {
    await using screen = await renderMinimap(0);
    expect(screen.container.querySelector("[data-testid=timeline-minimap]")).toBeNull();
  });

  it("draws the strips when there is room to press them", async () => {
    await using screen = await renderMinimap(24);
    expect(screen.container.querySelector("[data-testid=timeline-minimap]")).not.toBeNull();
  });
});
