import { describe, expect, it } from "vite-plus/test";
import type { CloseWindowBehavior } from "@t3tools/contracts";

import { makeMainWindowCloseHandler } from "./CloseWindow.ts";

function makeHarness(
  options: {
    platform?: NodeJS.Platform;
    quitting?: boolean;
    trayActive?: boolean;
    behavior?: () => Promise<CloseWindowBehavior>;
  } = {},
) {
  const calls: string[] = [];
  const handler = makeMainWindowCloseHandler({
    platform: options.platform ?? "win32",
    isQuitting: () => options.quitting ?? false,
    isTrayActive: () => options.trayActive ?? true,
    readBehavior: options.behavior ?? (() => Promise.resolve("tray")),
    hide: () => calls.push("hide"),
    closeForReal: () => calls.push("close"),
  });
  const event = { preventDefault: () => calls.push("prevent") };
  return { calls, close: () => handler(event) };
}

describe("main window close request", () => {
  it("hides the window and keeps the app running when the setting is tray", async () => {
    const { calls, close } = makeHarness();

    expect(await close()).toBe("hide");
    expect(calls).toEqual(["prevent", "hide"]);
  });

  it("closes the window for real when the setting is quit", async () => {
    const { calls, close } = makeHarness({ behavior: () => Promise.resolve("quit") });

    expect(await close()).toBe("close");
    expect(calls).toEqual(["prevent", "close"]);
  });

  it("falls back to the tray when the setting cannot be read", async () => {
    const { calls, close } = makeHarness({
      behavior: () => Promise.reject(new Error("unreadable")),
    });

    expect(await close()).toBe("hide");
    expect(calls).toEqual(["prevent", "hide"]);
  });

  it.each([
    ["macOS keeps its own convention", { platform: "darwin" as const }],
    ["a quit already under way", { quitting: true }],
    ["no tray to bring the window back from", { trayActive: false }],
  ])("lets the close through: %s", async (_name, options) => {
    const { calls, close } = makeHarness(options);

    expect(await close()).toBe("default");
    expect(calls).toEqual([]);
  });

  it("does not hide when a quit starts while the setting is being read", async () => {
    let quitting = false;
    const calls: string[] = [];
    const handler = makeMainWindowCloseHandler({
      platform: "linux",
      isQuitting: () => quitting,
      isTrayActive: () => true,
      readBehavior: () => {
        quitting = true;
        return Promise.resolve("tray");
      },
      hide: () => calls.push("hide"),
      closeForReal: () => calls.push("close"),
    });

    expect(await handler({ preventDefault: () => calls.push("prevent") })).toBe("close");
    expect(calls).toEqual(["prevent", "close"]);
  });
});
