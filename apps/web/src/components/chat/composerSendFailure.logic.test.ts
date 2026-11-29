import { describe, expect, it } from "vite-plus/test";

import {
  clearComposerSendFailure,
  scopedComposerBannerActionFailureId,
  upsertComposerSendFailure,
  visibleComposerSendFailures,
  withComposerBannerActionFailure,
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

  it("keeps pinned fanout and recovery entries when an ordinary failure arrives", () => {
    let state = upsertComposerSendFailure({}, failure("fanout:a", "draft-1"), true);
    state = upsertComposerSendFailure(state, failure("draft-recovery", "draft-1"), true);
    state = upsertComposerSendFailure(state, failure("paste-failure", "draft-1"));

    expect(visibleComposerSendFailures(state, "draft-1").map((entry) => entry.id)).toEqual([
      "fanout:a",
      "draft-recovery",
      "paste-failure",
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

describe("withComposerBannerActionFailure", () => {
  const item = {
    id: "b",
    variant: "warning" as const,
    icon: null,
    title: "已达到用量上限",
    description: "17:30 重置",
    dismissLabel: "关闭警告",
  };

  it("returns the original item when no failure is attached", () => {
    expect(withComposerBannerActionFailure(item, undefined, () => {})).toBe(item);
  });

  it("replaces the banner in place with the failure copy and its own dismiss", () => {
    const onDismiss = () => {};
    const next = withComposerBannerActionFailure(
      item,
      { title: "无法暂缓会话", description: "重置时间已过" },
      onDismiss,
    );
    expect(next.id).toBe("b");
    expect(next.variant).toBe("error");
    expect(next.title).toBe("无法暂缓会话");
    expect(next.description).toBe("重置时间已过");
    expect(next.onDismiss).toBe(onDismiss);
  });
});

describe("scopedComposerBannerActionFailureId", () => {
  it("prevents a shared environment banner id from reading another thread's failure", () => {
    const id = "environment-unavailable:local";
    const previousThreadKey = scopedComposerBannerActionFailureId("thread-a", id);
    const nextThreadKey = scopedComposerBannerActionFailureId("thread-b", id);
    expect(nextThreadKey).not.toBe(previousThreadKey);
    const failures = { [previousThreadKey]: { title: "无法重新连接电脑", description: "旧失败" } };
    expect(failures[nextThreadKey as keyof typeof failures]).toBeUndefined();
  });
});
