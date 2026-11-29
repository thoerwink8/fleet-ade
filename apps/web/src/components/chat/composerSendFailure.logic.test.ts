import { describe, expect, it } from "vite-plus/test";

import {
  clearComposerSendFailure,
  upsertComposerSendFailure,
  visibleComposerSendFailures,
  type ComposerSendFailure,
  type ComposerSendFailureState,
} from "./composerSendFailure.logic";

function failure(id: string, targetKey: string): ComposerSendFailure {
  return {
    id,
    targetKey,
    title: `无法启动 ${id}`,
    actions: [],
  };
}

describe("composerSendFailure visibility", () => {
  it("shows failures only for their own composer target", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(visibleComposerSendFailures(state, "env:thread-a").map((entry) => entry.id)).toEqual([
      "a",
    ]);
    expect(visibleComposerSendFailures(state, "env:thread-b")).toEqual([]);
    expect(visibleComposerSendFailures(state, "draft-1")).toEqual([]);
  });

  it("replaces an ordinary failure on the same target and keeps other targets", () => {
    let state: ComposerSendFailureState = {};
    state = upsertComposerSendFailure(state, failure("old", "env:thread-a"));
    state = upsertComposerSendFailure(state, failure("new", "env:thread-a"));
    state = upsertComposerSendFailure(state, failure("other", "env:thread-b"));

    expect(visibleComposerSendFailures(state, "env:thread-a").map((entry) => entry.id)).toEqual([
      "new",
    ]);
    expect(visibleComposerSendFailures(state, "env:thread-b").map((entry) => entry.id)).toEqual([
      "other",
    ]);
  });

  it("keeps independent fanout failures and clears only the successful model", () => {
    let state = upsertComposerSendFailure({}, failure("fanout:a", "draft-1"), true);
    state = upsertComposerSendFailure(state, failure("fanout:b", "draft-1"), true);

    expect(visibleComposerSendFailures(state, "draft-1").map((entry) => entry.id)).toEqual([
      "fanout:a",
      "fanout:b",
    ]);
    state = clearComposerSendFailure(state, "draft-1", "fanout:a");
    expect(visibleComposerSendFailures(state, "draft-1").map((entry) => entry.id)).toEqual([
      "fanout:b",
    ]);
  });

  it("updates a repeated failure without duplicating it", () => {
    let state = upsertComposerSendFailure({}, failure("draft-recovery", "draft-1"), true);
    state = upsertComposerSendFailure(
      state,
      { ...failure("draft-recovery", "draft-1"), description: "第二次失败" },
      true,
    );

    expect(visibleComposerSendFailures(state, "draft-1")).toHaveLength(1);
    expect(visibleComposerSendFailures(state, "draft-1")[0]?.description).toBe("第二次失败");
  });
});

describe("clearComposerSendFailure", () => {
  it("clears the whole target when no id is given", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(clearComposerSendFailure(state, "env:thread-a")).toEqual({});
  });

  it("leaves other failures untouched for an unknown id", () => {
    const state = upsertComposerSendFailure({}, failure("current", "env:thread-a"), true);

    expect(clearComposerSendFailure(state, "env:thread-a", "stale")).toBe(state);
    expect(visibleComposerSendFailures(state, "env:thread-a").map((entry) => entry.id)).toEqual([
      "current",
    ]);
  });

  it("is a no-op for an unknown target", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(clearComposerSendFailure(state, "env:missing")).toBe(state);
  });
});
