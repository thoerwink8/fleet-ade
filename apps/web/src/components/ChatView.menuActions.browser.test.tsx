import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthTerminalReadScope } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { dispatchMenuAction, hasMenuAction } from "~/shortcuts/dispatcher";
import { waitForThreadShell } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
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

// Keep this file separate because importing ChatView here takes 6-11s and the browser test
// timeout must include the initial transform.
it("toggles panels and opens a thread through their menu actions", async () => {
  const current = threadWithHistory("thread-current", 1);
  const target = threadWithHistory("thread-target", 1);
  using _environment = installFakeEnvironment([current, target]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, current.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${current.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${current.id}.`)).toBeVisible();
  // thread.open only jumps to threads the sidebar already lists.
  expect(await waitForThreadShell(scopeThreadRef(ENVIRONMENT_ID, target.id))).toBe(true);

  const panelKey = scopedThreadKey(threadRef);
  const toggleButton = page.getByRole("button", { name: "切换右侧面板" });
  // The pressed state comes from the same render rightPanelOpen drives, so
  // waiting for it is waiting for the handler's next render.
  await expect.element(toggleButton).not.toHaveAttribute("aria-pressed", "true");
  await act(() => dispatchMenuAction("rightPanel.toggle", "cli"));
  await expect.element(toggleButton).toHaveAttribute("aria-pressed", "true");
  expect(useRightPanelStore.getState().byThreadKey[panelKey]?.isOpen).toBe(true);
  await act(() => dispatchMenuAction("rightPanel.toggle", "cli"));
  await expect.element(toggleButton).not.toHaveAttribute("aria-pressed", "true");
  // The keyboard chord reaches the same registered action.
  await userEvent.keyboard("{Control>}{Alt>}b{/Alt}{/Control}");
  await expect.element(toggleButton).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Control>}{Alt>}b{/Alt}{/Control}");
  await expect.element(toggleButton).not.toHaveAttribute("aria-pressed", "true");

  // The handler refuses to open the drawer until the session's terminal
  // scope is known, and that arrives with the session handshake.
  await vi.waitFor(() => {
    expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(true);
  });
  // The drawer store persists across the tests in this file through localStorage,
  // so seed it instead of inheriting whatever an earlier test wrote. One closed
  // terminal also keeps the toggle off the terminal-spawn RPC path.
  useTerminalUiStateStore.getState().clearTerminalUiState(threadRef);
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, "term-seed");
  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalOpen,
  ).toBe(false);
  // The write is synchronous with the dispatch. Reading it in the same tick
  // keeps the server-side terminal reconciliation, which removes the seeded
  // terminal the server does not know, from racing the assertion.
  await act(async () => {});
  await act(() => dispatchMenuAction("terminal.toggle", "cli"));
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalOpen,
  ).toBe(true);

  // Ctrl+J closes it again through the same action.
  await userEvent.keyboard("{Control>}j{/Control}");
  await act(async () => {});
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalOpen,
  ).toBe(false);

  // With one environment connected the jump needs no --environment. An
  // environment the window is not connected to is unavailable and changes nothing.
  const currentPath = `/${ENVIRONMENT_ID}/${current.id}`;
  expect(router.state.location.pathname).toBe(currentPath);
  expect(
    dispatchMenuAction("thread.open", "cli", undefined, {
      thread: target.id,
      environment: "env-not-connected",
    }),
  ).not.toBe(true);
  expect(router.state.location.pathname).toBe(currentPath);

  expect(
    dispatchMenuAction("thread.open", "cli", undefined, { thread: "thread-unknown" }),
  ).not.toBe(true);
  expect(router.state.location.pathname).toBe(currentPath);

  await act(() => dispatchMenuAction("thread.open", "cli", undefined, { thread: target.id }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${target.id}`);
  });

  // A thread kept mounted under Settings is not what the window shows, so it
  // offers no panel commands, and the command line cannot act on it.
  expect(hasMenuAction("rightPanel.toggle")).toBe(true);
  expect(hasMenuAction("terminal.toggle")).toBe(true);
  await act(() => router.navigate({ to: "/settings" }));
  await act(async () => {});
  expect(hasMenuAction("rightPanel.toggle")).toBe(false);
  expect(hasMenuAction("terminal.toggle")).toBe(false);
});
