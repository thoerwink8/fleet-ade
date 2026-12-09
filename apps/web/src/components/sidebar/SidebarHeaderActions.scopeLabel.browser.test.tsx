import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarHeaderActions } from "./SidebarThreadHeader";

const noop = () => {};

function Harness({ withComputerFilter }: { withComputerFilter: boolean }) {
  const projectScopeAnchorRef = createRef<HTMLSpanElement>();
  return (
    <SidebarProvider>
      <div data-testid="chrome" className="flex items-center gap-1 pr-2" style={{ width: 340 }}>
        <div className="h-8 w-28 shrink-0" />
        <div className="flex min-w-0 flex-1 items-center justify-end">
          <SidebarHeaderActions
            hasProjects
            projectScope={null}
            projectScopeLabel="所有项目"
            projectScopeAnchorRef={projectScopeAnchorRef}
            onOpenProjectScope={noop}
            environmentFilter={
              withComputerFilter ? <button type="button" className="h-7 w-7 shrink-0" /> : undefined
            }
            onNewThread={noop}
            newThreadDisabled={false}
            newThreadShortcutLabel={null}
          />
        </div>
      </div>
    </SidebarProvider>
  );
}

// The label of the project filter is shown whole or not at all, never cut to "所…", also when a
// computer filter takes room from the same row.
it.each([false, true])(
  "shows the project filter label whole or hides it (computer filter: %s)",
  async (withComputerFilter) => {
    await using screen = await render(<Harness withComputerFilter={withComputerFilter} />);
    const chrome = screen.container.querySelector<HTMLElement>('[data-testid="chrome"]')!;
    const label = () => {
      const spans = [
        ...chrome.querySelectorAll<HTMLElement>('button[aria-label^="按项目筛选会话"] span'),
      ].filter((span) => span.getAttribute("aria-hidden") === null);
      return spans[spans.length - 1]!;
    };
    const shown = () => getComputedStyle(label()).display !== "none";

    for (const width of [340, 300, 260, 240, 220, 200, 180, 220, 260, 340]) {
      chrome.style.width = `${width}px`;
      await vi.waitFor(() => {
        // Settled: either it is hidden, or the whole label fits.
        if (shown()) expect(label().scrollWidth).toBeLessThanOrEqual(label().clientWidth);
      });
    }

    chrome.style.width = "340px";
    await vi.waitFor(() => expect(shown()).toBe(true));
    chrome.style.width = "180px";
    await vi.waitFor(() => expect(shown()).toBe(false));
  },
);
