import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { runProviderSignIn } from "./useProviderSignIn.logic.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const provider = (canAuthenticate: boolean | undefined) =>
  ({
    instanceId: claude,
    setup: canAuthenticate === undefined ? {} : { canAuthenticate },
  }) as ServerProvider;

const run = (current: ServerProvider | undefined, target: { startsInAppLogin: boolean }) => {
  const calls: string[] = [];
  const startLogin = vi.fn(async () => void calls.push("login"));
  const openSetup = vi.fn(() => void calls.push("open"));
  const refresh = vi.fn(async () => void calls.push("refresh"));
  return runProviderSignIn({
    target: { instanceId: claude, recheckStatus: true, ...target },
    refresh,
    startLogin,
    openSetup,
    currentProvider: () => current,
  }).then(() => ({ calls, startLogin, openSetup }));
};

describe("runProviderSignIn", () => {
  it.each([
    ["still signed out", provider(true), ["refresh", "login", "open"]],
    ["signed in after the refresh", provider(false), ["refresh", "open"]],
    ["no setup information", provider(undefined), ["refresh", "open"]],
    ["provider gone", undefined, ["refresh", "open"]],
  ])("%s", async (_name, current, expected) => {
    const result = await run(current, { startsInAppLogin: true });
    expect(result.calls).toEqual(expected);
  });

  it("never starts a login for an agent that signs in from settings", async () => {
    const result = await run(provider(true), { startsInAppLogin: false });
    expect(result.startLogin).not.toHaveBeenCalled();
    expect(result.openSetup).toHaveBeenCalledWith(claude);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("offline"))],
    ["resolves with a failed result", () => Promise.resolve({ _tag: "Failure" })],
  ])("does not start a login when the status refresh %s", async (_name, refresh) => {
    const startLogin = vi.fn(async () => undefined);
    const openSetup = vi.fn();
    await runProviderSignIn({
      target: { instanceId: claude, recheckStatus: true, startsInAppLogin: true },
      refresh,
      startLogin,
      openSetup,
      currentProvider: () => provider(true),
    });
    expect(startLogin).not.toHaveBeenCalled();
    expect(openSetup).toHaveBeenCalledWith(claude);
  });
});
