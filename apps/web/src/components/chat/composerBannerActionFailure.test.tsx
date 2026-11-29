import { describe, expect, it } from "vite-plus/test";

import { withComposerBannerActionFailure } from "./composerBannerActionFailure";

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
