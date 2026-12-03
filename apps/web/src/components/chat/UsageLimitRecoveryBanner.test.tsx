import { CHATGPT_WORKSPACE_USAGE_LIMIT_CODE } from "@t3tools/shared/usageLimits";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  getUsageLimitRecoveryButtonsState,
  usageLimitRecoveryBannerItem,
} from "./UsageLimitRecoveryBanner";

const stoppedAt = new Date(2026, 9, 20, 12, 0);

type AnyElement = {
  readonly props: { readonly children?: unknown; readonly onClick?: () => void };
};

/** The first element in a React tree whose props match; the tree is read as data, not rendered. */
function findElement(node: unknown, match: (props: AnyElement["props"]) => boolean): AnyElement {
  const found = (function walk(current: unknown): AnyElement | undefined {
    if (Array.isArray(current)) return current.map(walk).find((entry) => entry !== undefined);
    if (typeof current !== "object" || current === null || !("props" in current)) return undefined;
    const element = current as AnyElement;
    return match(element.props) ? element : walk(element.props.children);
  })(node);
  if (found === undefined) throw new Error("no matching element");
  return found;
}

function bannerDescription(resetAt: Date, timestampFormat: TimestampFormat) {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  }).description;
}

describe("usageLimitRecoveryBannerItem", () => {
  it.each([
    ["12-hour", "下午5:30 重置"],
    ["24-hour", "17:30 重置"],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerDescription(new Date(2026, 9, 20, 17, 30), timestampFormat)).toBe(expected);
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerDescription(new Date(2026, 9, 21, 17, 30), "24-hour")).toBe("明天 17:30 重置");
  });

  it("describes a workspace cap the same way as a personal ChatGPT limit", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      errorCode: CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
      resetAt: new Date(2026, 9, 20, 17, 30).toISOString(),
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onChange: async () => {},
    });
    expect(item.title).toBe("已达到 ChatGPT 用量上限");
    expect(item.description).toBe("17:30 重置");
  });

  it("tells a compatible endpoint's rate limit by its reason and opens that instance's settings", () => {
    const instanceId = ProviderInstanceId.make("relay_work");
    const opened = vi.fn();
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      errorCode: "responseTooManyFailedAttempts",
      relay: { reason: "rate_limited", instanceId },
      onOpenInstanceSettings: opened,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onChange: async () => {},
    });
    expect(item.title).toBe("兼容接口在限流（429），稍后再试。");
    expect(item.description).toBe("重置时间未知，请手动重试");
    const button = findElement(item.actions, (props) => props.children === "去设置检查");
    button.props.onClick?.();
    expect(opened).toHaveBeenCalledExactlyOnceWith(instanceId);
  });

  it("keeps resume and snooze saving states independent", () => {
    const resuming = getUsageLimitRecoveryButtonsState({
      pendingAction: "resume",
      scheduled: false,
      snoozed: false,
      resetPassed: false,
    });
    expect(resuming.resume).toEqual({ disabled: true, label: "正在保存…" });
    expect(resuming.snooze).toEqual({ disabled: false, label: "暂缓到重置时" });

    const snoozing = getUsageLimitRecoveryButtonsState({
      pendingAction: "snooze",
      scheduled: false,
      snoozed: false,
      resetPassed: false,
    });
    expect(snoozing.resume).toEqual({ disabled: false, label: "重置后自动继续" });
    expect(snoozing.snooze).toEqual({ disabled: true, label: "正在保存…" });
  });
});
