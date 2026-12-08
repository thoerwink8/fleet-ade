import { StrictMode, useState } from "react";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { act, render } from "../../../test/render";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { createWorkspaceFocusController } from "../../lib/workspaceFocus";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-a"),
};
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const popoverOpen = (threadRef: ScopedThreadRef) =>
  selectThreadPanelOpen(
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
    threadRef,
    "popover",
  );

function FoldedFiles() {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <div data-changed-files style={{ height: (expanded ? 30 : 8) * 32 }} />
      <button type="button" onClick={() => setExpanded((open) => !open)}>
        {expanded ? "收起" : "再显示 22 个"}
      </button>
    </>
  );
}

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  serverOverflowRows = 0,
  foldedList = false,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. Compact always takes 50px. */
  rows?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that expanded server lists add, which density ignores. */
  serverOverflowRows?: number;
  /** A changed-files list of 8 rows (32px) that a toggle grows to 30 rows. */
  foldedList?: boolean;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container }),
          registerTimeline: () => {},
          timeline: null,
          registerTimelineReveal: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : 50 }}>
                Details for {threadRef.threadId}
              </p>
              {density === "full" && automationRows > 0 ? (
                <section
                  data-thread-details-scheduled-list
                  style={{ height: automationRows * 100 }}
                />
              ) : null}
              {foldedList ? <FoldedFiles /> : null}
              {density === "full" && serverOverflowRows > 0 ? (
                <div
                  data-thread-details-server-overflow
                  style={{ height: serverOverflowRows * 100 }}
                />
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("stays open once opened", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(popoverOpen(threadB)).toBe(true);
});

it("closes a popup left open when the card switches inline, and reopens from the flag", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", false);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(false);

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("does not reopen the popover when the card returns from inline mode", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", false);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(false);
});

it("removes the leaving thread's popup on a thread switch", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadA} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await expect.element(page.getByText("Details for thread-a")).not.toBeInTheDocument();
});

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("returns to full density when hidden items make the content fit", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  await using screen = await render(<Card threadRef={threadB} inline fixture={fixture} rows={6} />);
  const card = page.getByRole("region", { name: "会话详情" });
  await expect.element(card).toHaveAttribute("data-density", "compact");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} rows={2} />);
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("keeps full density when many automations make the content tall", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} automationRows={6} />,
  );
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "会话详情" }))
    .toHaveAttribute("data-density", "full");
});

it("stays full while expanded server rows overflow", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} serverOverflowRows={4} />,
  );
  await expect
    .element(page.getByRole("region", { name: "会话详情" }))
    .toHaveAttribute("data-density", "full");
});

it("keeps full density after the changed-files list is expanded and folded again", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={1} foldedList />,
  );
  const card = page.getByRole("region", { name: "会话详情" });
  await expect.element(card).toHaveAttribute("data-density", "full");

  await page.getByRole("button", { name: "再显示 22 个" }).click();
  await expect.element(page.getByRole("button", { name: "收起" })).toBeVisible();
  await expect.element(card).toHaveAttribute("data-density", "full");

  await page.getByRole("button", { name: "收起" }).click();
  await expect.element(page.getByRole("button", { name: "再显示 22 个" })).toBeVisible();
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("opens the inline card with focus on the card, not its first action button, and Tab still reaches the button", async () => {
  using fixture = setup();
  const focus = createWorkspaceFocusController(document);
  try {
    await using _screen = await render(
      <StrictMode>
        <ChatCanvasContext
          value={{
            container,
            lane: { padding: 48, minChatWidth: 640 },
            layout: resolveChatCanvasLayout({ container }),
            registerTimeline: () => {},
            timeline: null,
            registerTimelineReveal: () => {},
            measureDetailsCard: () => {},
            detailsCardTopInset: 0,
            preferredDetailsCard: placement,
            detailsCardPlacement: placement,
          }}
        >
          <ThreadDetailsCard
            threadRef={threadA}
            anchor={fixture.anchor}
            handle={fixture.handle}
            contentKey="actions"
          >
            {() => (
              <Tooltip>
                <TooltipTrigger render={<button type="button">发布仓库</button>} />
                <TooltipPopup>发布仓库到远端</TooltipPopup>
              </Tooltip>
            )}
          </ThreadDetailsCard>
        </ChatCanvasContext>
      </StrictMode>,
    );
    await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadA, "inline", true));
    const button = page.getByRole("button", { name: "发布仓库" });
    await expect.element(button).toBeVisible();
    focus.request({ area: "details" });
    await expect
      .poll(() => document.activeElement?.hasAttribute("data-thread-details-card"))
      .toBe(true);
    expect(document.activeElement?.closest("button")).toBeNull();
    expect(document.querySelector("[data-slot=tooltip-popup]")).toBeNull();

    // Keyboard users still reach the button: Tab from the card lands on it.
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe("发布仓库");
  } finally {
    focus.dispose();
  }
});

it.each([
  { name: "a mouse click", keyboard: false, ring: false },
  { name: "a key press", keyboard: true, ring: true },
])(
  "opening the card after $name from a text field draws a focus ring only for the key press",
  async ({ keyboard, ring }) => {
    using fixture = setup();
    const focus = createWorkspaceFocusController(document);
    // A text field always matches :focus-visible, so script focus moved on from it matches too.
    const field = document.createElement("input");
    document.body.append(field);
    try {
      await using _screen = await render(<Card threadRef={threadA} inline fixture={fixture} />);
      await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadA, "inline", true));
      await expect.element(page.getByText("Details for thread-a")).toBeVisible();
      field.focus();
      if (keyboard) await userEvent.keyboard("a");
      else document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      focus.request({ area: "details" });
      await expect
        .poll(() => document.activeElement?.hasAttribute("data-thread-details-card"))
        .toBe(true);
      const card = document.activeElement as HTMLElement;
      expect(card.hasAttribute("data-workspace-keyboard-focus")).toBe(ring);
      expect(getComputedStyle(card).outlineStyle).toBe(ring ? "solid" : "none");
    } finally {
      focus.dispose();
      field.remove();
    }
  },
);
