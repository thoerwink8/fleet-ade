import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";

const env = EnvironmentId.make("env-a");

const state = vi.hoisted(() => ({
  shells: [] as unknown[],
  pending: new Map<string, unknown>(),
  respond: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../hooks/useThreadRouteTarget", () => ({ useThreadRouteRef: () => null }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("../state/entities", () => ({
  useQuietThreadShells: () => state.shells,
  readThreadShell: () => state.shells[0] ?? null,
}));
vi.mock("../state/shell", async () => ({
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
          : { type: "approval_request", requestId, prompt: "pnpm test" },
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

function setup(ids: ReadonlyArray<string>) {
  state.respond.mockReset();
  state.toast.mockReset();
  state.pending.clear();
  state.shells = ids.map((id, index) => thread(id, index === 0 ? "user_input" : "command", index));
}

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
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "lib", exact: true }).click();
  await vi.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "已在别处回答" })),
  );
});

it("keeps the card and shows the reason when the answer fails for another cause", async () => {
  setup(["b"]);
  state.respond.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("连接已断开"))));
  await using screen = await render(<ThreadRequestCards />);
  await screen.getByRole("button", { name: "src", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("连接已断开");
  expect(state.toast).not.toHaveBeenCalled();
});

it("closes one card without touching the others, and counts what does not fit", async () => {
  setup(["a", "b", "c", "d"]);
  await using screen = await render(<ThreadRequestCards />);
  await expect.element(screen.getByText("还有 1 个待回答")).toBeVisible();
  expect(
    screen.container.ownerDocument.querySelectorAll("section[aria-label^='会话 ']"),
  ).toHaveLength(3);
  await screen.getByRole("button", { name: "关闭这张卡片" }).first().click();
  await expect.element(screen.getByText("还有 1 个待回答")).not.toBeInTheDocument();
  expect(
    screen.container.ownerDocument.querySelectorAll("section[aria-label^='会话 ']"),
  ).toHaveLength(3);
  expect(state.respond).not.toHaveBeenCalled();
});

it("stays clear of the composer at phone width", async () => {
  setup(["a", "b", "c"]);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await using screen = await render(<ThreadRequestCards />);
  const composer = document.createElement("div");
  composer.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:140px";
  screen.container.append(composer);
  const stack = screen.container.ownerDocument.querySelector(
    "section[aria-label='其他会话在等你']",
  )!;
  const cards = stack.getBoundingClientRect();
  expect(cards.bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top);
  expect(cards.left).toBeGreaterThanOrEqual(0);
  expect(cards.right).toBeLessThanOrEqual(390);
});
