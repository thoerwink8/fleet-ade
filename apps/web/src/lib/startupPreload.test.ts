import { describe, expect, it } from "vite-plus/test";

import { preloadChatViewAtStartup, shouldPreloadChatViewAtStartup } from "./startupPreload";

describe("shouldPreloadChatViewAtStartup", () => {
  it.each([
    ["/6e430c4c-1d72-4a13-8ac2-694c10b19d38/mcp%3Afec7cd4b", "", true],
    ["/draft/abc", "", true],
    ["/", "#/6e430c4c/thread-1", true],
    ["/index.html", "#/draft/abc", true],
    ["/", "", false],
    ["/pair", "", false],
    ["/settings/general", "", false],
    ["/usage", "", false],
    ["/threads/env/thread", "", false],
    ["/env/thread/extra", "", false],
    ["/index.html", "#/settings/general", false],
  ])("%s %s -> %s", (pathname, hash, expected) => {
    expect(shouldPreloadChatViewAtStartup(pathname, hash)).toBe(expected);
  });

  it("calls the loader only for a thread page", () => {
    const calls: string[] = [];
    preloadChatViewAtStartup(() => calls.push("thread"), { pathname: "/env/thread", hash: "" });
    preloadChatViewAtStartup(() => calls.push("home"), { pathname: "/", hash: "" });
    expect(calls).toEqual(["thread"]);
  });
});
