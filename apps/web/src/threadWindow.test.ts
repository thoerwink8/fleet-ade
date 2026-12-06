import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  openInNewWindowLabel,
  openThreadInNewWindowFailureTitle,
  parseThreadWindowLocation,
  threadTabUrl,
} from "./threadWindow";

describe("parseThreadWindowLocation", () => {
  it("reads the thread out of a thread window's address", () => {
    expect(
      parseThreadWindowLocation({ search: "?window=thread", hash: "#/environment-1/thread-1" }),
    ).toEqual({
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("decodes ids that carry reserved characters", () => {
    expect(parseThreadWindowLocation({ search: "?window=thread", hash: "#/a%20b/c%2Fd" })).toEqual({
      environmentId: EnvironmentId.make("a b"),
      threadId: ThreadId.make("c/d"),
    });
  });

  it("is not a thread window without the marker, whatever the route says", () => {
    expect(parseThreadWindowLocation({ search: "", hash: "#/environment-1/thread-1" })).toBeNull();
    expect(
      parseThreadWindowLocation({ search: "?window=main", hash: "#/environment-1/thread-1" }),
    ).toBeNull();
  });

  it("refuses a route that does not name exactly one thread", () => {
    for (const hash of [
      "",
      "#/",
      "#/environment-1",
      "#/environment-1/",
      "#/e/t/extra",
      "#/%E0/t",
    ]) {
      expect(parseThreadWindowLocation({ search: "?window=thread", hash }), hash).toBeNull();
    }
  });
});

describe("threadTabUrl", () => {
  it("points a new tab at the thread's route on the same origin", () => {
    expect(
      threadTabUrl("https://app.example.test", {
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
      }),
    ).toBe("https://app.example.test/environment-1/thread-1");
  });

  it("escapes ids so they stay one path segment each", () => {
    expect(
      threadTabUrl("https://app.example.test/some/page", {
        environmentId: EnvironmentId.make("a b"),
        threadId: ThreadId.make("c/d"),
      }),
    ).toBe("https://app.example.test/a%20b/c%2Fd");
  });
});

describe("what the entry says", () => {
  it("names a tab in the browser, and the same surface in the failure notice", () => {
    expect(openInNewWindowLabel()).toBe("在新标签页打开");
    expect(openThreadInNewWindowFailureTitle()).toBe("无法在新标签页打开会话");
  });
});
