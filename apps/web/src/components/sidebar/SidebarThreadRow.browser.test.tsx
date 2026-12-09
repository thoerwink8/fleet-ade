import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Profiler, useSyncExternalStore, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { showContextMenuFallback } from "../../contextMenuFallback";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { makeThreadFixture } from "../../test-fixtures";
import { applyThemePalette, EMBER_THEME, GROVE_THEME } from "../../themePalette";
import { useUiStateStore } from "../../uiStateStore";
import { SidebarDraftBlock } from "./SidebarDraftBlock";
import { SortableThreadRow } from "./SidebarThreadRow";
import { TooltipProvider } from "../ui/tooltip";

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

const minuteClock = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let value = "2026-03-10T12:00";
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get() {
      return value;
    },
    set(next: string) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinute: () => useSyncExternalStore(minuteClock.subscribe, minuteClock.get, minuteClock.get),
}));

const shells = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let byKey = new Map<string, EnvironmentThreadShell>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read(ref: { environmentId: string; threadId: string } | null) {
      if (ref === null) return null;
      return byKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null;
    },
    reset(threads: readonly EnvironmentThreadShell[]) {
      byKey = new Map(threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]));
    },
    updateTitle(key: string, title: string) {
      const current = byKey.get(key);
      if (current === undefined) return;
      const next = new Map(byKey);
      next.set(key, { ...current, title });
      byKey = next;
      for (const listener of listeners) listener();
    },
  };
});

const nestedSessions = vi.hoisted(() => {
  const none: ReadonlyArray<ScopedThreadRef> = [];
  let byParentKey = new Map<string, ReadonlyArray<ScopedThreadRef>>();
  return {
    read(ref: ScopedThreadRef) {
      return byParentKey.get(`${ref.environmentId}:${ref.threadId}`) ?? none;
    },
    reset(entries: Record<string, ReadonlyArray<ScopedThreadRef>>) {
      byParentKey = new Map(Object.entries(entries));
    },
  };
});

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    useSyncExternalStore(
      shells.subscribe,
      () => shells.read(ref),
      () => shells.read(ref),
    ),
  useNestedSessionRefs: (ref: ScopedThreadRef) => nestedSessions.read(ref),
}));

// useOpenPrLink runs once per row render and nowhere else, so its calls count row renders.
// A child element passed in as a prop cannot: React skips it when the parent re-renders.
const rowBodyRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../lib/openPullRequestLink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/openPullRequestLink")>();
  return {
    ...actual,
    useOpenPrLink: (...args: Parameters<typeof actual.useOpenPrLink>) => {
      rowBodyRenders.count += 1;
      return actual.useOpenPrLink(...args);
    },
  };
});

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project-1");

function thread(id: string, title: string, extra: Record<string, unknown> = {}) {
  return makeThreadFixture({
    environmentId,
    projectId,
    id: ThreadId.make(id),
    title,
    ...extra,
  });
}

function rowProps(
  id: string,
  title: string,
  extra: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return {
    sortableId: `thread:${id}`,
    sortableDisabled: true,
    contextDrag: false,
    thread: thread(id, title, extra),
    variant: "card" as const,
    variantAction: "settle" as const,
    settlementSupported: true,
    snoozeSupported: true,
    pinningSupported: true,
    isPinned: false,
    dropVerb: null,
    dragOverPinned: false,
    sweepAction: null,
    snoozeWakeLabelText: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    openPullRequestsInRightPanel: false,
    jumpLabel: null,
    currentEnvironmentId: "local",
    environmentLabel: null,
    environmentMachine: "desktop" as const,
    scratchMachineLabel: null,
    project: null,
    projectDisplayName: "fleet-ade",
    providerEntryByInstanceId: new Map(),
    timestampFormat: "24-hour" as const,
    onThreadClick: () => {},
    onThreadActivate: () => {},
    onStartRename: () => {},
    onRenameTitleChange: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: () => {},
    onSettle: () => {},
    onActionSweepStart: () => {},
    onUnsettle: () => {},
    onSnooze: () => {},
    onUnsnooze: () => {},
    onUnpin: () => {},
    onAcknowledgeWoke: () => {},
    ...overrides,
  };
}

function Host(props: { children: ReactNode }) {
  return <TooltipProvider delay={150}>{props.children}</TooltipProvider>;
}

function px(value: string): number {
  const match = value.match(/(-?\d+(?:\.\d+)?)px/);
  return match ? Number(match[1]) : Number.NaN;
}

function probeColor(variable: string): string {
  const probe = document.createElement("div");
  probe.style.backgroundColor = `var(${variable})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return color;
}

function seedDraftRows(
  entries: ReadonlyArray<{
    readonly id: string;
    readonly prompt: string;
    readonly createdAt?: string;
  }>,
) {
  const initial = useComposerDraftStore.getState();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const projectRef = scopeProjectRef(environmentId, projectId);
  const store = useComposerDraftStore.getState();
  for (const entry of entries) {
    const draftId = DraftId.make(entry.id);
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId: ThreadId.make(`${entry.id}-thread`),
      ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    });
    store.setPrompt(draftId, entry.prompt);
  }
  return {
    [Symbol.dispose]() {
      useComposerDraftStore.setState(initial, true);
    },
  };
}

function seedNestedSessions(entries: Record<string, ReadonlyArray<ScopedThreadRef>>) {
  nestedSessions.reset(entries);
  useUiStateStore.setState({ threadNestExpandedByKey: {} });
  return {
    [Symbol.dispose]() {
      nestedSessions.reset({});
      useUiStateStore.setState({ threadNestExpandedByKey: {} });
    },
  };
}

describe("sidebar nested sessions", () => {
  it("lists nested sessions under their parent and gives the open one the selection", async () => {
    const parent = thread("parent", "指挥会话");
    const older = thread("task-older", "先派的任务");
    // On a row of its own this finished, never-opened thread would carry the new-result dot.
    const newer = thread("task-newer", "后派的任务", {
      lastVisitedAt: "2026-03-01T00:00:00.000Z",
      runtime: null,
      latestRun: {
        runId: RunId.make("run-newer"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-03-02T00:00:00.000Z",
        assistantMessageId: null,
      },
    });
    // Its sessions are idle, so the shell left them out and only the server's count names them.
    const unloaded = thread("unloaded", "没打开过的会话");
    const unloadedSource = { ...unloaded.source, nestedSessionCount: 3 };
    shells.reset([parent, older, newer]);
    using _nested = seedNestedSessions({
      [`${environmentId}:parent`]: [
        { environmentId, threadId: newer.id },
        { environmentId, threadId: older.id },
      ],
    });
    const onThreadActivate = vi.fn();
    const onThreadClick = vi.fn();
    const parentProps = (overrides: Record<string, unknown> = {}) =>
      rowProps("parent", "指挥会话", {}, { onThreadActivate, onThreadClick, ...overrides });
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow {...parentProps()} />
          <SortableThreadRow
            {...rowProps("unloaded", "没打开过的会话", { source: unloadedSource })}
          />
        </ul>
      </Host>,
    );
    await expect
      .element(page.getByRole("button", { name: "展开 3 个子会话" }))
      .toHaveAttribute("aria-expanded", "false");
    const parentRow = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:parent"]')!;
    const nestedRows = () => [
      ...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-row-nested"]'),
    ];

    // Hover swaps the time for the wider actions, and the count is pressed, so it stays put.
    const unloadedRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:unloaded"]',
    )!;
    const countLeft = () =>
      unloadedRow.querySelector(".ade-trow-nest-toggle")!.getBoundingClientRect().left;
    const restingLeft = countLeft();
    await userEvent.hover(unloadedRow);
    expect(unloadedRow.matches(":hover")).toBe(true);
    expect(countLeft()).toBe(restingLeft);
    await userEvent.unhover(unloadedRow);

    const expand = page.getByRole("button", { name: "展开 2 个子会话" });
    await expect.element(expand).toHaveAttribute("aria-expanded", "false");
    expect(nestedRows()).toHaveLength(0);

    await expand.click();
    await expect
      .element(page.getByRole("button", { name: "收起 2 个子会话" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(onThreadClick).not.toHaveBeenCalled();
    const rows = nestedRows();
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(["后派的任务", "先派的任务"]);
    for (const row of rows) {
      expect(row.getBoundingClientRect().height).toBe(32);
      expect(row.getAttribute("data-sidebar-parent")).toBe("local:parent");
      expect(row.closest("li[data-thread-item]")).toBe(parentRow().closest("li"));
      expect(row.querySelector(".fa-dot")).toBeNull();
    }
    // One status gutter in: the 8px dot column and the gap after it.
    expect(rows[0]!.getBoundingClientRect().left - parentRow().getBoundingClientRect().left).toBe(
      20,
    );
    // Sweeps and drags walk these items, and a nested session is neither swept nor dragged.
    expect(screen.container.querySelectorAll("li[data-thread-item]")).toHaveLength(2);

    await userEvent.click(rows[1]!);
    expect(onThreadActivate).toHaveBeenCalledExactlyOnceWith({ environmentId, threadId: older.id });
    expect(onThreadClick).not.toHaveBeenCalled();

    await screen.rerender(
      <Host>
        <ul>
          <SortableThreadRow
            {...parentProps({ isActive: true, activePath: ["local:task-older"] })}
          />
        </ul>
      </Host>,
    );
    await expect
      .element(page.getByRole("button", { name: "先派的任务" }))
      .toHaveAttribute("aria-current", "page");
    expect(parentRow().getAttribute("aria-current")).toBeNull();
    expect(parentRow().getAttribute("aria-selected")).toBeNull();

    // Collapsed, the parent is the nearest row left to stand in for the open session.
    await page.getByRole("button", { name: "收起 2 个子会话" }).click();
    await vi.waitFor(() => {
      expect(parentRow().getAttribute("aria-current")).toBe("page");
    });
    expect(nestedRows()).toHaveLength(0);
  });
});

describe("sidebar thread row density", () => {
  it("paints every row as one 32px line at 390 and 1280", async () => {
    using _draftStore = seedDraftRows([{ id: "draft-density", prompt: "草稿单行对齐检查" }]);
    const projectKey = `${environmentId}:${projectId}`;
    const running = thread("running", "排查登录超时", {
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-03-10T12:00:00.000Z",
      },
    });
    const unread = thread("unread", "有新回复", {
      lastVisitedAt: "2026-03-01T00:00:00.000Z",
      runtime: null,
      latestRun: {
        runId: RunId.make("run-unread"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-03-02T00:00:00.000Z",
        assistantMessageId: null,
      },
    });
    await using screen = await render(
      <Host>
        <ul>
          <SidebarDraftBlock
            projectByKey={new Map()}
            projectDisplayNameByKey={new Map([[projectKey, "fleet-ade"]])}
            scopedProjectKeys={null}
            routeDraftId={null}
            onNavigateToDraft={() => {}}
            onDraftContextMenu={() => {}}
          />
          <SortableThreadRow {...rowProps("idle", "普通会话")} />
          <SortableThreadRow
            {...rowProps("running", "排查登录超时", {
              runtime: running.runtime,
            })}
          />
          <SortableThreadRow
            {...rowProps("unread", "有新回复", {
              lastVisitedAt: unread.lastVisitedAt,
              runtime: unread.runtime,
              latestRun: unread.latestRun,
            })}
          />
          <SortableThreadRow
            {...rowProps(
              "approval",
              "等你批准",
              {},
              {
                attention: { category: "approval", blocking: true, unseen: true },
              },
            )}
          />
        </ul>
      </Host>,
    );

    const draft = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="draft:draft-density"]',
    )!;
    const idle = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:idle"]')!;
    const approval = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:approval"]',
    )!;
    const unreadRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:unread"]',
    )!;
    const runningRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:running"]',
    )!;

    const measure = () => {
      const idleStyle = getComputedStyle(idle);
      const draftStyle = getComputedStyle(draft);
      const title = getComputedStyle(idle.querySelector(".t")!);
      const draftTitle = getComputedStyle(draft.querySelector(".t")!);
      const time = getComputedStyle(idle.querySelector(".tm")!);
      const draftTime = getComputedStyle(draft.querySelector(".tm")!);
      const draftBadge = draft.querySelector<HTMLElement>('[data-slot="badge"]')!;
      const draftBadgeStyle = getComputedStyle(draftBadge);
      const unreadTitle = getComputedStyle(unreadRow.querySelector(".t")!);
      expect(idle.getBoundingClientRect().height).toBe(32);
      expect(draft.getBoundingClientRect().height).toBe(32);
      expect(approval.getBoundingClientRect().height).toBe(32);
      expect(title.fontSize).toBe("14px");
      expect(title.fontWeight).toBe("400");
      expect(draftTitle.fontSize).toBe("14px");
      expect(Number(draftTitle.fontWeight)).toBeLessThanOrEqual(500);
      expect(draftTitle.fontWeight).toBe("400");
      expect(draftTitle.whiteSpace).toBe("nowrap");
      expect(draftTitle.textOverflow).toBe("ellipsis");
      expect(unreadTitle.fontWeight).toBe("400");
      expect(title.whiteSpace).toBe("nowrap");
      expect(title.textOverflow).toBe("ellipsis");
      expect(time.fontSize).toBe("12px");
      expect(time.fontVariantNumeric).toContain("tabular-nums");
      expect(time.color).toBe(probeColor("--fa-fg-muted"));
      expect(draftTime.fontSize).toBe("12px");
      expect(draftTime.fontVariantNumeric).toContain("tabular-nums");
      expect(draftTime.color).toBe(probeColor("--fa-fg-muted"));
      expect(draftBadge.textContent).toBe("草稿");
      expect(draftBadgeStyle.fontSize).toBe("12px");
      expect(Number(draftBadgeStyle.fontWeight)).toBeLessThanOrEqual(500);
      expect(draftBadgeStyle.height).toBe("20px");
      expect(idleStyle.borderTopWidth).toBe("0px");
      expect(idleStyle.boxShadow).toBe("none");
      expect(px(idleStyle.borderTopLeftRadius)).toBeLessThanOrEqual(8);
      expect(idleStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(draftStyle.borderTopWidth).toBe("0px");
      expect(draftStyle.boxShadow).toBe("none");
      expect(px(draftStyle.borderTopLeftRadius)).toBeLessThanOrEqual(8);
      expect(draftStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(idle.querySelector(".lead")!).width).toBe("8px");
      expect(getComputedStyle(draft.querySelector(".lead")!).width).toBe("8px");
      expect(idle.querySelector(".lead")!.childElementCount).toBe(0);
      expect(getComputedStyle(runningRow.querySelector(".fa-dot")!).backgroundColor).toBe(
        probeColor("--fa-success"),
      );
      expect(unreadRow.querySelector(".fa-dot")?.className).toContain("fa-dot--new");
      expect(approval.querySelector(".s")).toBeNull();
      expect(approval.querySelector(".tm")?.textContent).toBe("等你批准");
      expect(approval.querySelector(".fa-dot")?.className).toContain("fa-dot--needs");
    };

    await page.viewport(1280, 800);
    measure();
    const wide = idle.getBoundingClientRect().height;
    await page.viewport(390, 844);
    measure();
    expect(idle.getBoundingClientRect().height).toBe(wide);
    expect(draft.getBoundingClientRect().height).toBe(wide);
  });

  it("keeps the placeholder height equal to the painted height across 200 rows", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => (
      <SortableThreadRow key={index} {...rowProps(`dense-${index}`, `会话 ${index}`)} />
    ));
    await using screen = await render(
      <Host>
        <div data-testid="scroller" style={{ height: 320, overflow: "auto" }}>
          <ul>{rows}</ul>
        </div>
      </Host>,
    );
    const scroller = screen.getByTestId("scroller").element();
    const items = [...scroller.querySelectorAll("li")];
    expect(items).toHaveLength(200);
    for (const item of items.slice(0, 8)) {
      const block = getComputedStyle(item).containIntrinsicBlockSize;
      expect(item.offsetHeight).toBe(px(block));
    }
    const before = scroller.scrollHeight;
    scroller.scrollTop = before;
    expect(scroller.scrollHeight).toBe(before);
    expect(px(getComputedStyle(items[0]!).containIntrinsicBlockSize)).toBe(32);
  });

  it("mounts the hover card only after the row opens and keeps closed rows unsubscribed", async () => {
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow
            {...rowProps("preview", "标题", {
              latestMessagePreview: { role: "assistant", text: "摘要预览" },
              turnCount: 3,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
            })}
          />
        </ul>
      </Host>,
    );
    const row = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:preview"]')!;
    expect(document.querySelector('[data-testid="sidebar-thread-details"]')).toBeNull();
    await userEvent.hover(row);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-row-preview"]')?.textContent).toBe(
        "摘要预览",
      );
    });
    const card = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]')!;
    const cardStyle = getComputedStyle(card);
    expect(card.classList.contains("ade-pop-panel")).toBe(true);
    expect(px(cardStyle.borderTopLeftRadius)).toBe(12);
    expect(cardStyle.borderTopWidth).toBe("1px");
    expect(cardStyle.backdropFilter === "none" || cardStyle.backdropFilter === "").toBe(true);
    expect(cardStyle.backgroundColor).toBe(probeColor("--fa-overlay"));
    expect(document.querySelector('[data-testid="sidebar-row-counts"]')?.textContent).toBe("3 轮");
    await userEvent.unhover(row);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-thread-details"]')).toBeNull();
    });
  });

  it("keeps the hover card closed while the row title is being renamed", async () => {
    using _timers = fakeTimers();
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow
            {...rowProps("renaming", "标题", {}, { isRenaming: true, renamingTitle: "标题" })}
          />
        </ul>
      </Host>,
    );
    const row = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:renaming"]')!;
    await userEvent.hover(row);
    // The rename input takes focus inside the row, which would open the card on its own.
    row.querySelector<HTMLInputElement>("input")!.focus();
    await vi.advanceTimersByTimeAsync(500);
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("does not open the hover card when a closing context menu hands focus back to the row", async () => {
    using _timers = fakeTimers();
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow {...rowProps("menu", "标题")} />
        </ul>
      </Host>,
    );
    const row = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:menu"]')!;
    const card = () => document.querySelector('[data-slot="tooltip-popup"]');
    // Keyboard focus is the one way onto a row that opens the card.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(row);
    await vi.waitFor(() => expect(card()).not.toBeNull());
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(card()).toBeNull());

    void showContextMenuFallback([{ id: "a", label: "操作" }], { x: 20, y: 20 });
    await vi.waitFor(() => expect(document.activeElement).not.toBe(row));
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(row));
    await vi.advanceTimersByTimeAsync(500);
    expect(card()).toBeNull();

    // Moving focus onto the row by keyboard still opens it.
    row.blur();
    await userEvent.keyboard("{Shift}");
    row.focus();
    expect(document.activeElement).toBe(row);
    await vi.waitFor(() => expect(card()).not.toBeNull());
  });

  it("lays the hover card out from its left padding with a 12px project icon", async () => {
    const project = {
      environmentId,
      workspaceRoot: "/work/example",
      title: "example",
      faviconPath: null,
      projectIcon: { kind: "monogram", text: "EX", color: "amber" },
    };
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow {...rowProps("icon", "标题", {}, { project })} />
        </ul>
      </Host>,
    );
    const row = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:icon"]')!;
    await userEvent.hover(row);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-thread-details"]')).not.toBeNull();
    });
    const details = document.querySelector<HTMLElement>('[data-testid="sidebar-thread-details"]')!;
    const card = details.closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
    const icon = details.querySelector<HTMLElement>("span[aria-hidden]")!;
    // Layout sizes, not bounding boxes: the card opens at 98% scale.
    expect(icon.offsetWidth).toBe(12);
    expect(icon.offsetHeight).toBe(12);
    // The library's .fa-tip centres its children; the content must fill the card's padding box.
    const padding =
      px(getComputedStyle(card).paddingLeft) + px(getComputedStyle(card).paddingRight);
    expect(details.offsetWidth).toBe(card.clientWidth - padding);
  });

  it("opens the details card from the always-visible button that touch screens use", async () => {
    await using screen = await render(
      <Host>
        <ul>
          <SortableThreadRow {...rowProps("touch", "标题")} />
        </ul>
      </Host>,
    );
    expect(document.querySelector('[data-testid="sidebar-thread-details"]')).toBeNull();
    // Hidden under a fine pointer, so click through the DOM instead of a pointer event.
    screen.container.querySelector<HTMLButtonElement>('button[aria-label="会话详情"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-thread-details"]')).not.toBeNull();
    });
  });

  it("follows selected, hover, and mark colors in the default theme, Grove, and Ember", async () => {
    using _draftStore = seedDraftRows([
      { id: "draft-current", prompt: "当前草稿", createdAt: "2026-03-10T12:00:00.000Z" },
      { id: "draft-hover", prompt: "悬停草稿", createdAt: "2026-03-10T11:00:00.000Z" },
    ]);
    const projectKey = `${environmentId}:${projectId}`;
    await using screen = await render(
      <Host>
        <ul>
          <SidebarDraftBlock
            projectByKey={new Map()}
            projectDisplayNameByKey={new Map([[projectKey, "fleet-ade"]])}
            scopedProjectKeys={null}
            routeDraftId="draft-current"
            onNavigateToDraft={() => {}}
            onDraftContextMenu={() => {}}
          />
          <SortableThreadRow {...rowProps("current", "当前", {}, { isActive: true })} />
          <SortableThreadRow
            {...rowProps("work", "运行", {
              runtime: {
                status: "running",
                activeRunId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerName: "Codex",
                lastError: null,
                updatedAt: "2026-03-10T12:00:00.000Z",
              },
            })}
          />
          <SortableThreadRow
            {...rowProps("bad", "出错", {
              runtime: {
                status: "failed",
                activeRunId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerName: "Codex",
                lastError: "boom",
                lastErrorClass: "unknown",
                updatedAt: "2026-03-10T12:00:00.000Z",
              },
            })}
          />
        </ul>
      </Host>,
    );
    const root = document.documentElement;
    const draftCurrent = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="draft:draft-current"]',
    )!;
    const draftHover = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="draft:draft-hover"]',
    )!;
    const current = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="local:current"]',
    )!;
    const work = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:work"]')!;
    const bad = screen.container.querySelector<HTMLElement>('[data-sidebar-row="local:bad"]')!;
    const appearances = ["light", "dark"] as const;
    const themes = [
      { id: "default", apply: () => applyThemePalette("light", "light") },
      {
        id: GROVE_THEME.id,
        apply: (appearance: "light" | "dark") => applyThemePalette(GROVE_THEME.id, appearance),
      },
      {
        id: EMBER_THEME.id,
        apply: (appearance: "light" | "dark") => applyThemePalette(EMBER_THEME.id, appearance),
      },
    ];
    try {
      for (const theme of themes) {
        for (const appearance of appearances) {
          root.classList.toggle("dark", appearance === "dark");
          root.dataset.theme = appearance;
          if (theme.id === "default") applyThemePalette(appearance, appearance);
          else theme.apply(appearance);
          const selected = getComputedStyle(current).backgroundColor;
          const draftSelected = getComputedStyle(draftCurrent).backgroundColor;
          const running = getComputedStyle(work.querySelector(".fa-dot")!).backgroundColor;
          const error = getComputedStyle(bad.querySelector(".fa-dot")!).backgroundColor;
          expect(selected, `${theme.id} ${appearance} selected`).toBe(probeColor("--fa-selected"));
          expect(draftSelected, `${theme.id} ${appearance} draft selected`).toBe(
            probeColor("--fa-selected"),
          );
          expect(running, `${theme.id} ${appearance} running`).toBe(probeColor("--fa-success"));
          expect(error, `${theme.id} ${appearance} error`).toBe(probeColor("--fa-danger"));
          await userEvent.hover(work);
          const hoverImage = getComputedStyle(work).backgroundImage;
          expect(hoverImage, `${theme.id} ${appearance} hover`).toContain("linear-gradient");
          await userEvent.unhover(work);
          await userEvent.hover(draftHover);
          const draftHoverImage = getComputedStyle(draftHover).backgroundImage;
          expect(draftHoverImage, `${theme.id} ${appearance} draft hover`).toContain(
            "linear-gradient",
          );
          await userEvent.unhover(draftHover);
        }
      }
    } finally {
      root.classList.remove("dark");
      delete root.dataset.theme;
      delete root.dataset.themeId;
      applyThemePalette("light", "light");
    }
  });

  it("re-renders only the row whose shell changed", async () => {
    const first = thread("a", "会话 A");
    const second = thread("b", "会话 B");
    shells.reset([first, second]);
    const counts = { a: 0, b: 0 };
    await using screen = await render(
      <Host>
        <Profiler
          id="a"
          onRender={() => {
            counts.a += 1;
          }}
        >
          <SortableThreadRow {...rowProps("a", "会话 A")} />
        </Profiler>
        <Profiler
          id="b"
          onRender={() => {
            counts.b += 1;
          }}
        >
          <SortableThreadRow {...rowProps("b", "会话 B")} />
        </Profiler>
      </Host>,
    );
    expect(screen.container.querySelectorAll(".t")[0]?.textContent).toBe("会话 A");
    // Rows commit again after mount (visibility lease). Take the baseline once both are quiet.
    let settled = "";
    await vi.waitFor(() => {
      const now = JSON.stringify(counts);
      const stable = now === settled;
      settled = now;
      expect(stable).toBe(true);
    });
    const before = { a: counts.a, b: counts.b };
    await act(() => {
      shells.updateTitle(`${environmentId}:a`, "会话 A 已更新");
    });
    expect(screen.container.querySelectorAll(".t")[0]?.textContent).toBe("会话 A 已更新");
    expect(counts.a).toBeGreaterThan(before.a);
    expect(counts.b).toBe(before.b);
  });

  it("ticks the minute label without re-rendering the row", async () => {
    minuteClock.set("2026-03-10T12:00");
    shells.reset([thread("clock", "计时", { updatedAt: "2026-03-10T12:00:30.000Z" })]);
    await using clockScreen = await render(
      <Host>
        <SortableThreadRow
          {...rowProps("clock", "计时", { updatedAt: "2026-03-10T12:00:30.000Z" })}
        />
      </Host>,
    );
    // The row commits again after mount (visibility lease). Count from once it is quiet.
    let settled = -1;
    await vi.waitFor(() => {
      const now = rowBodyRenders.count;
      const stable = now === settled;
      settled = now;
      expect(stable).toBe(true);
    });
    const rowRenders = rowBodyRenders.count;
    expect(clockScreen.container.querySelector(".tm")?.textContent).toBe("刚刚");
    await act(() => {
      minuteClock.set("2026-03-10T12:02");
    });
    expect(rowBodyRenders.count).toBe(rowRenders);
    expect(clockScreen.container.querySelector(".tm")?.textContent).toBe("1 分钟");
  });
});
