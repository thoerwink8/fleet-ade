import { describe, expect, it } from "vite-plus/test";

import {
  clearComposerSendFailure,
  upsertComposerSendFailure,
  visibleComposerSendFailure,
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
  it("shows a failure only for its own composer target", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(visibleComposerSendFailure(state, "env:thread-a")?.id).toBe("a");
    // Another thread, or a draft, never sees it.
    expect(visibleComposerSendFailure(state, "env:thread-b")).toBeUndefined();
    expect(visibleComposerSendFailure(state, "draft-1")).toBeUndefined();
  });

  it("replaces an earlier failure on the same target and keeps others", () => {
    let state: ComposerSendFailureState = {};
    state = upsertComposerSendFailure(state, failure("old", "env:thread-a"));
    state = upsertComposerSendFailure(state, failure("new", "env:thread-a"));
    state = upsertComposerSendFailure(state, failure("other", "env:thread-b"));

    expect(visibleComposerSendFailure(state, "env:thread-a")?.id).toBe("new");
    expect(visibleComposerSendFailure(state, "env:thread-b")?.id).toBe("other");
  });
});

describe("clearComposerSendFailure", () => {
  it("clears the whole target when no id is given (dismiss / success / delete)", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(clearComposerSendFailure(state, "env:thread-a")).toEqual({});
  });

  it("does not clear a newer failure when a stale retry resolves", () => {
    let state = upsertComposerSendFailure({}, failure("old", "env:thread-a"));
    state = upsertComposerSendFailure(state, failure("new", "env:thread-a"));

    // An old retry finishing must not dismiss the replacement failure.
    expect(clearComposerSendFailure(state, "env:thread-a", "old")).toBe(state);
    expect(clearComposerSendFailure(state, "env:thread-a", "new")).toEqual({});
  });

  it("is a no-op for an unknown target", () => {
    const state = upsertComposerSendFailure({}, failure("a", "env:thread-a"));

    expect(clearComposerSendFailure(state, "env:missing")).toBe(state);
  });
});

describe("report → visible → retry-success → gone", () => {
  it("surfaces a failure, then clears it once the retry succeeds", () => {
    // A send fails and is recorded for its composer.
    let state = upsertComposerSendFailure({}, failure("send-1", "env:thread-a"));
    expect(visibleComposerSendFailure(state, "env:thread-a")).toBeDefined();

    // Navigating away hides it; coming back shows it again (state is retained).
    expect(visibleComposerSendFailure(state, "env:thread-b")).toBeUndefined();
    expect(visibleComposerSendFailure(state, "env:thread-a")?.id).toBe("send-1");

    // The retry succeeds and clears exactly this failure.
    state = clearComposerSendFailure(state, "env:thread-a", "send-1");
    expect(visibleComposerSendFailure(state, "env:thread-a")).toBeUndefined();
  });
});
