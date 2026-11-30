import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  shells: [] as unknown[],
  archived: [] as unknown[],
}));

vi.mock(import("../../state/entities"), () => ({
  useThreadRelationshipShells: (() => state.shells) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archived } }],
  })) as never,
}));

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { ThreadDetailsSideChats } from "./ThreadDetailsSideChats";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("main");
const parentRef = scopeThreadRef(environmentId, threadId);

function sideChat(id: string, title: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    title,
    status: "idle",
    createdAt: DateTime.makeUnsafe("2026-12-01T08:00:00.000Z"),
    lineage: {
      parentThreadId: threadId,
      relationshipToParent: "fork",
      rootThreadId: threadId,
      sideChat: true,
    },
    ...patch,
  };
}

const openTabs = () =>
  (useRightPanelStore.getState().byThreadKey[scopedThreadKey(parentRef)]?.surfaces ?? []).map(
    (surface) => surface.id,
  );

function resetState(): Disposable {
  const reset = () => {
    state.shells = [];
    state.archived = [];
    useRightPanelStore.setState({ byThreadKey: {} });
  };
  reset();
  return { [Symbol.dispose]: reset };
}

it("shows the 侧聊 group inside a 390px column with a running side chat's title and status word", async () => {
  using _state = resetState();
  state.shells = [sideChat("running", "Check the migration", { status: "running" })];
  await using screen = await render(
    <div style={{ width: 390 }}>
      <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />
    </div>,
  );
  const section = document.querySelector<HTMLElement>("[data-thread-details-side-chats]")!;
  expect(section.querySelector("#thread-details-side-chats-heading")?.textContent).toBe(
    "侧聊 · 1 个运行中",
  );
  const row = screen.getByRole("button", { name: "Check the migration" });
  await expect.element(row).toBeVisible();
  expect(row.element().textContent).toContain("运行中");
  expect(section.getBoundingClientRect().right).toBeLessThanOrEqual(390);
  expect(row.element().scrollWidth).toBeLessThanOrEqual(row.element().clientWidth);
});

it("shows nothing when the session has no side chat, however many belong to others", async () => {
  using _state = resetState();
  state.shells = [
    sideChat("other", "Someone else's", {
      lineage: { parentThreadId: ThreadId.make("elsewhere"), sideChat: true },
    }),
    sideChat("fork", "A plain fork", {
      lineage: { parentThreadId: threadId, relationshipToParent: "fork" },
    }),
  ];
  await using _screen = await render(
    <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />,
  );
  expect(document.querySelector("[data-thread-details-side-chats]")).toBeNull();
});

it("opens the side chat's tab from its row", async () => {
  using _state = resetState();
  state.shells = [sideChat("running", "Check the migration", { status: "running" })];
  await using screen = await render(
    <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />,
  );
  expect(openTabs()).toEqual([]);
  await screen.getByRole("button", { name: "Check the migration" }).click();
  expect(openTabs()).toEqual(["side-chat:running"]);
});

it("folds closed side chats under 已关闭, and expanding shows them and opens one", async () => {
  using _state = resetState();
  state.shells = [
    sideChat("running", "Live question", { status: "running" }),
    sideChat("done", "Finished question"),
  ];
  state.archived = [sideChat("old", "Archived question", { archivedAt: "2026-11-01T00:00:00Z" })];
  await using screen = await render(
    <div style={{ width: 390 }}>
      <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />
    </div>,
  );
  await expect.element(screen.getByRole("button", { name: "Live question" })).toBeVisible();
  expect(document.body.textContent).not.toContain("Finished question");
  const toggle = screen.getByRole("button", { name: "已关闭 2" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(screen.getByRole("button", { name: "Finished question" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Archived question" })).toBeVisible();
  await screen.getByRole("button", { name: "Finished question" }).click();
  expect(openTabs()).toEqual(["side-chat:done"]);
});

it("moves a side chat out of 已关闭 while its tab is open", async () => {
  using _state = resetState();
  state.shells = [sideChat("done", "Finished question")];
  useRightPanelStore.getState().openSideChat(parentRef, ThreadId.make("done"));
  await using screen = await render(
    <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />,
  );
  await expect.element(screen.getByRole("button", { name: "Finished question" })).toBeVisible();
  expect(document.querySelector("[data-side-chats-closed-toggle]")).toBeNull();
});

it("shows a side chat's full title in its tooltip", async () => {
  using _state = resetState();
  const longTitle = "Side chat question with a title that the side chat row truncates";
  state.shells = [sideChat("side", longTitle, { status: "running" })];
  await using _screen = await render(
    <div style={{ width: 240 }}>
      <ThreadDetailsSideChats environmentId={environmentId} threadId={threadId} />
    </div>,
  );
  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});
