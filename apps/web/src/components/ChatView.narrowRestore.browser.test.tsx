import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

async function openThreadWithPanelLeftOpen(width: number) {
  const thread = threadWithHistory("thread-restore", 1);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 844);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useRightPanelStore.getState().open(threadRef, "diff");
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.isOpen).toBe(true);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
  return { app, environment, restoreViewport, threadRef };
}

it("opens a thread on a phone without the panel a wider window left open", async () => {
  const { app, environment, restoreViewport, threadRef } = await openThreadWithPanelLeftOpen(390);
  using _environment = environment;
  await using _viewport = restoreViewport;
  await using _app = app;
  const toggle = page.getByRole("button", { name: "切换右侧面板" });
  await expect.element(toggle).not.toHaveAttribute("aria-pressed", "true");
  const state = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
  expect(state?.isOpen).toBe(false);
  expect(state?.surfaces.length).toBeGreaterThan(0);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("keeps restoring the panel on a wide window", async () => {
  const { app, environment, restoreViewport, threadRef } = await openThreadWithPanelLeftOpen(1440);
  using _environment = environment;
  await using _viewport = restoreViewport;
  await using _app = app;
  await expect
    .element(page.getByRole("button", { name: "切换右侧面板" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.isOpen).toBe(true);
});
