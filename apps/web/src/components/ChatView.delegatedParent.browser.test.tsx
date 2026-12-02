import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes 6-11s; importing it here keeps
// that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerPendingThreadTitles,
  installFakeEnvironment,
  threadReadFailure,
  threadTitleReads,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const PARENT_ID = ThreadId.make("parent-thread");
const CHILD_ID = ThreadId.make("child-thread");
const childPath = `/${ENVIRONMENT_ID}/${CHILD_ID}`;

// One fake environment stands in for the connected remote one: the parent is absent from this
// client's shell, as for a parent never loaded here, and only a thread-titles read can tell.
const delegated = (extra?: Partial<FakeThread>, id: ThreadId = CHILD_ID): FakeThread => ({
  ...threadWithHistory(id, 1),
  delegatedFrom: { environmentId: ENVIRONMENT_ID, threadId: PARENT_ID, title: "父线程" },
  ...extra,
});

async function renderChild(thread: FakeThread) {
  const path = `/${ENVIRONMENT_ID}/${thread.id}`;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  return { app, router };
}

const openParent = () => page.getByRole("button", { name: "打开父会话" });

it.each([
  { parent: "deleted there", titles: () => Effect.succeed({}), notice: "父会话已删除" },
  { parent: "unreadable", titles: threadReadFailure, notice: "无法打开父会话" },
])("keeps the child open with a notice when its remote parent is $parent", async (row) => {
  using _environment = installFakeEnvironment([delegated()], { threadTitles: row.titles });
  const { app, router } = await renderChild(delegated());
  await using _app = app;
  await openParent().click();
  await expect.element(page.getByText(row.notice)).toBeVisible();
  expect(threadTitleReads()).toEqual([[PARENT_ID]]);
  expect(router.state.location.pathname).toBe(childPath);
});

it("opens a remote parent that still exists", async () => {
  using _environment = installFakeEnvironment([delegated()], {
    threadTitles: () => Effect.succeed({ [PARENT_ID]: "父线程" }),
  });
  const { app, router } = await renderChild(delegated());
  await using _app = app;
  await openParent().click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${PARENT_ID}`);
  });
  expect(page.getByText("父会话已删除").elements()).toHaveLength(0);
});

it("guards the open button of a delegated subagent's bar the same way", async () => {
  // Its own id: the app's thread store outlives a test and would keep the earlier shape.
  const thread = delegated({ providerSubagent: true }, ThreadId.make("subagent-thread"));
  using _environment = installFakeEnvironment([thread]);
  const { app, router } = await renderChild(thread);
  await using _app = app;
  await expect.element(page.getByText("独立运行")).toBeVisible();
  // The banner's action comes first in the page; the bar's is the one beside 独立运行.
  const barOpen = openParent().nth(1);
  await expect.element(barOpen).toBeVisible();
  expect(barOpen.element().parentElement?.textContent).toContain("独立运行");
  await barOpen.click();
  await expect.element(page.getByText("父会话已删除")).toBeVisible();
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);
});

it("reads once for two clicks and leaves the user where they went when the read answers late", async () => {
  using _environment = installFakeEnvironment([delegated()], { holdThreadTitles: true });
  const { app, router } = await renderChild(delegated());
  await using _app = app;
  await openParent().click();
  await vi.waitFor(() => expect(threadTitleReads()).toHaveLength(1));
  await openParent().click();
  await act(() => router.navigate({ to: "/settings" }));
  await act(() => answerPendingThreadTitles({ [PARENT_ID]: "父线程" }));
  expect(threadTitleReads()).toHaveLength(1);
  expect(router.state.location.pathname).toBe("/settings");
});

it("reads once for two clicks in the same frame", async () => {
  using _environment = installFakeEnvironment([delegated()], { holdThreadTitles: true });
  const { app } = await renderChild(delegated());
  await using _app = app;
  const button = openParent().element() as HTMLElement;
  await act(async () => {
    button.click();
    button.click();
  });
  await vi.waitFor(() => expect(threadTitleReads()).toHaveLength(1));
  await act(() => answerPendingThreadTitles({ [PARENT_ID]: "父线程" }));
  expect(threadTitleReads()).toHaveLength(1);
});
