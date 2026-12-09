import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

const env = EnvironmentId.make("env-a");

const state = vi.hoisted(() => ({
  shells: [] as Array<{ id: string }>,
  listeners: new Set<() => void>(),
  pending: new Map<string, unknown>(),
  // What the session's own detail says about its request; the card hands it to the stack.
  status: "pending" as string,
  respond: vi.fn(),
  toast: vi.fn(),
  onToast: null as (() => void) | null,
}));

vi.mock("../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../hooks/useThreadRouteTarget", () => ({ useThreadRouteRef: () => null }));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("../state/entities", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useQuietThreadShells: () =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.shells,
      ),
    readThreadShell: (ref: { threadId: string }) =>
      state.shells.find((shell) => shell.id === ref.threadId) ?? null,
    useQuietThreadProjection: (ref: { threadId: string }) => ({
      projection: { runtimeRequests: [{ id: `req-${ref.threadId}`, status: state.status }] },
    }),
  };
});
vi.mock("../state/shell", () => ({
  liveShellEnvironmentIdsAtom: Atom.make(new Set(["env-a"])),
}));
vi.mock("../state/threads", () => ({
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {} },
  environmentThreadDetails: {
    pendingRequestsAtom: (ref: { threadId: string }) =>
      Atom.make(state.pending.get(ref.threadId) ?? null),
  },
}));

import { ThreadRequestCards } from "./ThreadRequestCards";
import { requestCardsSlotRef } from "./ThreadRequestCards.slot";

const LONG_COMMAND = Array.from({ length: 40 }, (_, i) => `pnpm run step-${i}`).join("\n");

function thread(id: string, kind: "user_input" | "command", minute: number) {
  const requestId = `req-${id}`;
  const createdAt = DateTime.makeUnsafe(`2026-06-20T10:0${minute}:00.000Z`);
  state.pending.set(
    id,
    derivePendingThreadRequests({
      runtimeRequests: [
        {
          id: RuntimeRequestId.make(requestId),
          kind,
          status: "pending",
          createdAt,
          responseCapability: { type: "live", providerSessionId: "s", supportsFeedback: false },
        },
      ],
      turnItems: [
        kind === "user_input"
          ? {
              type: "user_input_request",
              requestId,
              questions: [
                {
                  id: "q",
                  header: "目录",
                  question: "用哪个目录？",
                  options: [
                    { label: "src", description: "源码" },
                    { label: "lib", description: "库" },
                  ],
                },
              ],
            }
          : { type: "approval_request", requestId, prompt: LONG_COMMAND },
      ],
    } as never),
  );
  return {
    environmentId: env,
    id: ThreadId.make(id),
    title: `会话 ${id}`,
    archivedAt: null,
    lineage: { relationshipToParent: "none" },
    snoozedUntil: null,
    hasPendingApprovals: kind !== "user_input",
    hasPendingUserInput: kind === "user_input",
    pendingSubagentRequest: null,
    source: {
      pendingRuntimeRequest: { id: RuntimeRequestId.make(requestId), kind, createdAt },
    },
  };
}

function setup(ids: ReadonlyArray<string>, kinds: "mixed" | "approvals" = "mixed") {
  state.respond.mockReset();
  state.toast.mockReset();
  state.pending.clear();
  state.status = "pending";
  state.shells = ids.map((id, index) =>
    thread(id, kinds === "mixed" && index === 0 ? "user_input" : "command", index),
  );
}

/** Publishes new shell rows to the mounted stack, as the live list does. */
async function publishShells(next: typeof state.shells) {
  await act(() => {
    state.shells = next;
    for (const listener of state.listeners) listener();
  });
}

/** The rows no longer carry the request, as after an answer elsewhere. */
const withoutRequests = () =>
  publishShells(
    state.shells.map((shell) => ({ ...shell, source: { pendingRuntimeRequest: null } })),
  );

const cardCount = (container: HTMLElement) =>
  container.ownerDocument.querySelectorAll("section[aria-label^='会话 ']").length;

it("answers another session's question from a click, through that session's command", async () => {
  setup(["b"]);
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "src", exact: true }).click();
  expect(state.respond).toHaveBeenCalledWith({
    environmentId: env,
    input: { threadId: "b", requestId: "req-b", answers: { q: "src" } },
  });
});

it("says the request was answered elsewhere when the server refuses a late answer", async () => {
  setup(["b"]);
  state.respond.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Runtime request req-b is resolved."))),
  );
  const toasted = new Promise<void>((resolve) => (state.onToast = resolve));
  state.toast.mockImplementation(() => state.onToast?.());
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "lib", exact: true }).click();
  await toasted;
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "已在别处回答" }));
});

it("does not call a cancelled request answered elsewhere", async () => {
  setup(["b"]);
  state.respond.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Runtime request req-b is cancelled."))),
  );
  const toasted = new Promise<void>((resolve) => (state.onToast = resolve));
  state.toast.mockImplementation(() => state.onToast?.());
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "lib", exact: true }).click();
  await toasted;
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "这个请求已结束" }));
});

it("keeps the card and shows the reason when the answer fails for another cause", async () => {
  setup(["b"]);
  state.respond.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("连接已断开"))));
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "src", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("连接已断开");
  expect(state.toast).not.toHaveBeenCalled();
});

it("tells you when another device answered a card you did not touch", async () => {
  setup(["b"]);
  state.status = "resolved";
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByRole("button", { name: "src", exact: true })).toBeVisible();
  await withoutRequests();
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "已在别处回答" }));
});

it("also tells you when the list drops the request before the session detail catches up", async () => {
  setup(["b"]);
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByRole("button", { name: "src", exact: true })).toBeVisible();
  await withoutRequests();
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "已在别处回答" }));
});

it("stays quiet when the request was cancelled rather than answered", async () => {
  setup(["b"]);
  state.status = "cancelled";
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByRole("button", { name: "src", exact: true })).toBeVisible();
  await withoutRequests();
  expect(state.toast).not.toHaveBeenCalled();
});

it("stays quiet when the card goes but the list still carries the request", async () => {
  setup(["b"]);
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByRole("button", { name: "src", exact: true })).toBeVisible();
  // The list keeps the request while it stops offering the thread, as when its computer drops.
  await publishShells(
    state.shells.map((shell) => ({ ...shell, archivedAt: "2026-06-20T11:00:00.000Z" })),
  );
  expect(cardCount(screen.container)).toBe(0);
  expect(state.toast).not.toHaveBeenCalled();
});

it("closes one card without touching the others, and counts what does not fit", async () => {
  setup(["a", "b", "c", "d"]);
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByText("还有 1 个待回答")).toBeVisible();
  expect(cardCount(screen.container)).toBe(3);
  await screen.getByRole("button", { name: "关闭这张卡片" }).first().click();
  await expect.element(screen.getByText("还有 1 个待回答")).not.toBeInTheDocument();
  expect(cardCount(screen.container)).toBe(3);
  expect(state.respond).not.toHaveBeenCalled();
});

async function withViewport(width: number, height: number) {
  const before = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(before.width, before.height) };
}

function stackOf(container: HTMLElement) {
  return container.ownerDocument.querySelector("section[aria-label='其他会话在等你']")!;
}

it("scrolls instead of running under the top bar on a short window", async () => {
  setup(["a", "b", "c"], "approvals");
  await using _viewport = await withViewport(1280, 720);
  await using screen = await render(<ThreadRequestCards />);
  const topbarBottom = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--workspace-topbar-height"),
  );
  const stack = stackOf(screen.container);
  const rect = stack.getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(topbarBottom);
  expect(rect.bottom).toBeLessThanOrEqual(720);
  expect(stack.scrollHeight).toBeGreaterThan(stack.clientHeight);
});

it("stays above a tall composer on a wide window", async () => {
  setup(["a", "b", "c"]);
  await using _viewport = await withViewport(1280, 720);
  document.documentElement.style.setProperty("--composer-inset-bottom", "320px");
  using _inset = {
    [Symbol.dispose]: () =>
      document.documentElement.style.removeProperty("--composer-inset-bottom"),
  };
  await using screen = await render(<ThreadRequestCards />);
  expect(stackOf(screen.container).getBoundingClientRect().bottom).toBeLessThanOrEqual(720 - 320);
});

it("stays clear of a tall composer at phone width", async () => {
  setup(["a", "b", "c"]);
  await using _viewport = await withViewport(390, 800);
  document.documentElement.style.setProperty("--composer-inset-bottom", "320px");
  using _inset = {
    [Symbol.dispose]: () =>
      document.documentElement.style.removeProperty("--composer-inset-bottom"),
  };
  await using screen = await render(<ThreadRequestCards />);
  const composer = document.createElement("div");
  composer.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:320px";
  screen.container.append(composer);
  const cards = stackOf(screen.container).getBoundingClientRect();
  expect(cards.bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top);
  expect(cards.left).toBeGreaterThanOrEqual(0);
  expect(cards.right).toBeLessThanOrEqual(390);
});

it("docks in the composer's strip so the column makes room for it", async () => {
  setup(["a", "b"]);
  await using _viewport = await withViewport(1440, 900);
  await using screen = await render(<ThreadRequestCards />);
  expect(stackOf(screen.container).getAttribute("data-request-cards")).toBe("floating");

  // A composer column: the strip, then the composer, both in flow.
  const column = document.createElement("div");
  column.style.cssText =
    "position:fixed;left:240px;right:0;bottom:0;display:flex;flex-direction:column";
  const strip = document.createElement("div");
  const composer = document.createElement("div");
  composer.style.height = "100px";
  column.append(strip, composer);
  document.body.append(column);
  using _column = { [Symbol.dispose]: () => column.remove() };
  const before = column.getBoundingClientRect().height;
  const release = requestCardsSlotRef(strip);
  await act(() => {});
  using _slot = { [Symbol.dispose]: () => release() };

  const docked = stackOf(strip);
  expect(docked.getAttribute("data-request-cards")).toBe("docked");
  expect(getComputedStyle(docked).position).not.toBe("fixed");
  // The strip grew by the cards' height, so whatever sits above the column is pushed up.
  expect(column.getBoundingClientRect().height).toBeGreaterThan(before + 100);
  expect(docked.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    composer.getBoundingClientRect().top,
  );

  await act(() => release());
  expect(stackOf(screen.container).getAttribute("data-request-cards")).toBe("floating");
});

function stripIn(parent: HTMLElement, id: string) {
  const strip = document.createElement("div");
  strip.id = id;
  parent.append(strip);
  return strip;
}

it("lets go of only its own strip, falling back to the one registered before", async () => {
  setup(["a"]);
  await using screen = await render(<ThreadRequestCards />);
  const first = stripIn(screen.container, "first");
  const second = stripIn(screen.container, "second");
  const releaseFirst = requestCardsSlotRef(first);
  const releaseSecond = requestCardsSlotRef(second);
  await act(() => {});
  expect(stackOf(second).parentElement?.id).toBe("second");

  // The latest one goes: the one before it takes over again.
  await act(() => releaseSecond());
  expect(stackOf(first).parentElement?.id).toBe("first");
  await act(() => releaseFirst());
  expect(stackOf(screen.container).getAttribute("data-request-cards")).toBe("floating");

  // The earlier one goes while a later one is up: the later one stays.
  const releaseA = requestCardsSlotRef(first);
  const releaseB = requestCardsSlotRef(second);
  await act(() => releaseA());
  expect(stackOf(second).parentElement?.id).toBe("second");
  await act(() => releaseB());
  expect(stackOf(screen.container).getAttribute("data-request-cards")).toBe("floating");
});

it("floats outside any inert tree when no strip is registered", async () => {
  setup(["a"]);
  await using screen = await render(
    <>
      {/* The kept session's column is inert and registers no strip, so the cards float outside it. */}
      <div inert data-testid="kept-session" />
      <ThreadRequestCards />
    </>,
  );
  const cards = stackOf(screen.container);
  expect(cards.getAttribute("data-request-cards")).toBe("floating");
  expect(cards.closest("[inert]")).toBeNull();
  await expect.element(page.getByRole("button", { name: "关闭这张卡片" }).first()).toBeVisible();
});
