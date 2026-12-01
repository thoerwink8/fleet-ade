import { describe, expect, it } from "vite-plus/test";

import {
  heldActionOriginLabel,
  heldActionOutcomeText,
  heldActionTitle,
} from "./botHeldActions.logic";

describe("held action card text", () => {
  it("names the category the maintainer is being asked about", () => {
    expect(heldActionTitle({ category: "delete" })).toBe("暂缓动作 · 删除");
    expect(heldActionTitle({ category: "spend" })).toBe("暂缓动作 · 花钱");
  });

  it("names the thread it came from", () => {
    const base = { originThreadId: "a", currentThreadId: "a", originTitle: "旧" };
    expect(heldActionOriginLabel(base)).toBe("当前会话");
    expect(heldActionOriginLabel({ ...base, currentThreadId: "b" })).toBe("旧");
    expect(heldActionOriginLabel({ ...base, currentThreadId: "b", originTitle: null })).toBe(
      "较早的会话",
    );
  });

  it("turns an answer into a settled line and leaves idle and sending blank", () => {
    expect(heldActionOutcomeText({ status: "answered", resolution: "approve" })).toContain(
      "已批准",
    );
    expect(heldActionOutcomeText({ status: "answered", resolution: "decline" })).toContain(
      "已拒绝",
    );
    expect(heldActionOutcomeText({ status: "failed", message: "出错" })).toBe("出错");
    expect(heldActionOutcomeText({ status: "idle" })).toBeNull();
    expect(heldActionOutcomeText({ status: "sending", resolution: "approve" })).toBeNull();
  });
});
