import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  mergeCalls: [] as unknown[],
  shells: [] as unknown[],
  archived: [] as unknown[],
}));

vi.mock(import("../../state/entities"), () => ({
  useThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() => state.shells) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archived } }],
    error: null,
    isLoading: false,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async (input: unknown) => {
    state.mergeCalls.push(input);
    return state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")));
  }) as never,
}));

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ThreadHeaderRelations } from "./ThreadHeaderRelations";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  state.commandSucceeds = false;
  state.mergeCalls = [];
  state.archived = [];
  state.shells = [{ id: "source", title: "Source", lineage: forkLineage("source") }];
  state.projection = {
    thread: {
      id: threadId,
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    providerThreads: [],
    providerSessions: [],
  };
}

function forkLineage(parent: string | null, extra: { sideChat?: boolean } = {}) {
  return {
    parentThreadId: parent,
    relationshipToParent: parent === null ? null : "fork",
    rootThreadId: "source",
    ...extra,
  };
}

const header = () => (
  <ToastProvider timeout={0}>
    <ThreadHeaderRelations environmentId={environmentId} threadId={threadId} />
  </ToastProvider>
);

it("keeps a 44px touch hit area on the button at 390px", async () => {
  setup();
  const prev = { width: window.innerWidth, height: window.innerHeight };
  const session = cdp();
  await page.viewport(390, 844);
  await session.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await session.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "pointer", value: "coarse" },
      { name: "hover", value: "none" },
    ],
  });
  await using _pointer = {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await session.send("Emulation.clearDeviceMetricsOverride");
      await page.viewport(prev.width, prev.height);
    },
  };
  await using screen = await render(header());
  await vi.waitFor(() => expect(window.matchMedia("(pointer: coarse)").matches).toBe(true));

  const button = screen.getByRole("button", { name: "会话关系" });
  await expect.element(button).toBeVisible();
  const element = button.element() as HTMLButtonElement;
  await vi.waitFor(() => {
    expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    expect(
      Number.parseFloat(getComputedStyle(element, "::after").minHeight),
    ).toBeGreaterThanOrEqual(44);
  });
  // Under 768px only the icon shows.
  expect(getComputedStyle(element.querySelector("span")!).display).toBe("none");
});

it("offers the original session and merges back with the run it resolved", async () => {
  setup();
  state.commandSucceeds = true;
  await using screen = await render(header(), { router: "/environment/fork" });

  await screen.getByRole("button", { name: "会话关系" }).click();
  await expect.element(page.getByRole("menuitem", { name: "原会话：Source" })).toBeVisible();
  await page.getByRole("menuitem", { name: "合并回原会话" }).click();

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/environment/source");
  });
  expect(state.mergeCalls).toEqual([
    {
      environmentId,
      input: { sourceThreadId: "fork", targetThreadId: "source", runId: "run" },
    },
  ]);
});

it("reports a rejected merge and stays on the fork", async () => {
  setup();
  await using screen = await render(header(), { router: "/environment/fork" });

  await screen.getByRole("button", { name: "会话关系" }).click();
  await page.getByRole("menuitem", { name: "合并回原会话" }).click();

  await expect.element(page.getByText("无法合并回去", { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it.each([
  ["merge", "无法合并回去", "合并回原会话"],
  ["disconnect", "无法断开智能体会话", "断开智能体会话"],
])("clears the previous %s error after a successful retry", async (action, title, item) => {
  setup();
  if (action === "disconnect") {
    const projection = state.projection as {
      thread: { activeProviderThreadId: string };
      providerThreads: unknown[];
      providerSessions: unknown[];
    };
    projection.thread.activeProviderThreadId = "pt";
    projection.providerThreads = [{ id: "pt", appThreadId: threadId, providerSessionId: "ps" }];
    projection.providerSessions = [{ id: "ps", status: "ready" }];
  }
  await using screen = await render(header(), { router: "/environment/fork" });

  const runAction = async () => {
    await screen.getByRole("button", { name: "会话关系" }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };

  await runAction();
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  state.commandSucceeds = true;
  await runAction();

  await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      action === "merge" ? "/environment/source" : "/environment/fork",
    );
  });
});

it("disables merging and says why while the fork has no run", async () => {
  setup();
  (state.projection as { runs: unknown[] }).runs = [];
  await using screen = await render(header());

  await screen.getByRole("button", { name: "会话关系" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "合并回原会话" }))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByText("请先在这个分叉中完成一次运行，再合并回去")).toBeVisible();
});

it("lists the forks of this thread without side chats and opens the one clicked", async () => {
  setup();
  const fork = (id: string, title: string, extra: { sideChat?: boolean } = {}) => ({
    id,
    title,
    lineage: forkLineage("fork", extra),
    forkedFrom: null,
  });
  state.shells = [
    ...state.shells,
    fork("child-a", "Try the other API"),
    fork("child-b", "Second attempt"),
    fork("side", "A side question", { sideChat: true }),
  ];
  await using screen = await render(header(), { router: "/environment/fork" });

  await screen.getByRole("button", { name: "会话关系" }).click();
  await expect.element(page.getByText("分叉", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Second attempt" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "A side question" }))
    .not.toBeInTheDocument();
  await page.getByRole("menuitem", { name: "Try the other API" }).click();

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/environment/child-a");
  });
});

it("folds archived forks under 已归档 N and opens the one clicked", async () => {
  setup();
  const archivedFork = (id: string, title: string) => ({
    id,
    title,
    lineage: forkLineage("fork"),
    forkedFrom: null,
  });
  state.archived = [archivedFork("old-a", "Shelved idea"), archivedFork("old-b", "Dropped path")];
  await using screen = await render(header(), { router: "/environment/fork" });

  await screen.getByRole("button", { name: "会话关系" }).click();
  const fold = page.getByRole("menuitem", { name: "已归档 2" });
  await expect.element(fold).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Shelved idea" }))
    .not.toBeInTheDocument();
  await fold.click();
  await expect.element(page.getByRole("menuitem", { name: "Dropped path" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Shelved idea" }).click();

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/environment/old-a");
  });
});

it("shows the button on a thread that is not a fork but has forks, and offers no group when none", async () => {
  setup();
  (state.projection as { thread: { lineage: unknown } }).thread.lineage = forkLineage(null);
  state.shells = [
    { id: "child-a", title: "Try the other API", lineage: forkLineage("fork"), forkedFrom: null },
  ];
  await using screen = await render(header());

  await screen.getByRole("button", { name: "会话关系" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Try the other API" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: /原会话/ })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitem", { name: "断开智能体会话" }))
    .not.toBeInTheDocument();
});

it("disconnects the agent session with the same input as the details panel", async () => {
  setup();
  const projection = state.projection as {
    thread: { activeProviderThreadId: string };
    providerThreads: unknown[];
    providerSessions: unknown[];
  };
  projection.thread.activeProviderThreadId = "pt";
  projection.providerThreads = [{ id: "pt", appThreadId: threadId, providerSessionId: "ps" }];
  projection.providerSessions = [{ id: "ps", status: "ready" }];
  state.commandSucceeds = true;
  await using screen = await render(header(), { router: "/environment/fork" });

  await screen.getByRole("button", { name: "会话关系" }).click();
  await page.getByRole("menuitem", { name: "断开智能体会话" }).click();

  await vi.waitFor(() => {
    expect(state.mergeCalls).toEqual([{ environmentId, input: { threadId: "fork" } }]);
  });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("reports a rejected disconnect", async () => {
  setup();
  const projection = state.projection as {
    thread: { activeProviderThreadId: string };
    providerThreads: unknown[];
    providerSessions: unknown[];
  };
  projection.thread.activeProviderThreadId = "pt";
  projection.providerThreads = [{ id: "pt", appThreadId: threadId, providerSessionId: "ps" }];
  projection.providerSessions = [{ id: "ps", status: "ready" }];
  await using screen = await render(header());

  await screen.getByRole("button", { name: "会话关系" }).click();
  await page.getByRole("menuitem", { name: "断开智能体会话" }).click();

  await expect.element(page.getByText("无法断开智能体会话", { exact: true })).toBeVisible();
});

it("has no button when there is no parent, no fork and no session to disconnect", async () => {
  setup();
  (state.projection as { thread: { lineage: unknown } }).thread.lineage = forkLineage(null);
  state.shells = [];
  await using screen = await render(header());

  expect(screen.container.querySelector("[data-thread-header-relations]")).toBeNull();
});
