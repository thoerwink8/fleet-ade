import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  runningRun,
  threadWithHistory,
  userInputItem,
  userItem,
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

it("keeps Stop reachable on a phone while a run waits on a question", async () => {
  const base = threadWithHistory("thread-question", 0);
  const requestId = RuntimeRequestId.make("request-question");
  const runId = RunId.make("thread-question-run-0");
  const thread = {
    ...base,
    pendingUserInput: requestId,
    runs: [runningRun(base.id, runId, 1, "thread-question-user-0")],
    items: [
      userItem(base.id, runId, "thread-question-user-0", 0, "go"),
      userInputItem(base.id, runId, 1, requestId),
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Strict schemas").first()).toBeVisible();
  // The footer keeps its own Stop, which a phone-width layout hides; the bar over the answer must carry one too.
  const bar = document.querySelector("[data-chat-composer-mobile-pending-actions]");
  expect(bar?.querySelector('button[aria-label="停止"]')).not.toBeNull();
});
