import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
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

/** A thread whose latest run waits on an open question, so the sidebar lists it under 等你处理. */
function waitingThread(name: string) {
  const base = threadWithHistory(name, 0);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  const runId = RunId.make(`${name}-run-0`);
  return {
    ...base,
    pendingUserInput: requestId,
    runs: [runningRun(base.id, runId, 1, `${name}-user-0`)],
    items: [
      userItem(base.id, runId, `${name}-user-0`, 0, "go"),
      userInputItem(base.id, runId, 1, requestId),
    ],
  };
}

async function openThread(threadId: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  return { router, app: await render(<AppRoot router={router} />, { router: false }) };
}

// The default for 输入框：发送并跳到下一个等你处理的会话 is mod+alt+shift+enter, and mod is Ctrl off macOS.
const SEND_AND_NEXT_WAITING = "{Control>}{Alt>}{Shift>}{Enter}{/Shift}{/Alt}{/Control}";

it("sends from an idle thread and opens the thread waiting on you, with the composer focused", async () => {
  const current = threadWithHistory("send-next-current", 1);
  const waiting = waitingThread("send-next-waiting");
  using _environment = installFakeEnvironment([current, waiting], { acceptCommands: true });
  const { router, app } = await openThread(current.id);
  await using _app = app;
  await expect.element(page.getByText(`Answer 0 for ${current.id}.`)).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("hand this one off");
  await userEvent.keyboard(SEND_AND_NEXT_WAITING);

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", threadId: current.id }),
    ),
  );
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${waiting.id}`),
  );
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(page.getByTestId("composer-editor").element()),
  );
});

it("stays on the thread after sending when nothing else waits on you", async () => {
  const current = threadWithHistory("send-next-only", 1);
  const other = threadWithHistory("send-next-idle", 1);
  using _environment = installFakeEnvironment([current, other], { acceptCommands: true });
  const { router, app } = await openThread(current.id);
  await using _app = app;
  await expect.element(page.getByText(`Answer 0 for ${current.id}.`)).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("nobody else is waiting");
  await userEvent.keyboard(SEND_AND_NEXT_WAITING);

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", threadId: current.id }),
    ),
  );
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${current.id}`);
});
