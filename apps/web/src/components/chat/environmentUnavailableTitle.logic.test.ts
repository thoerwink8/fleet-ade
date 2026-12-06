import { describe, expect, it } from "vite-plus/test";

import { resolveSidebarOfflineBanner } from "../Sidebar.logic";
import { environmentUnavailableTitle } from "./environmentUnavailableTitle.logic";

describe("environmentUnavailableTitle", () => {
  it("uses the sidebar's state word while reconnecting and after giving up", () => {
    expect(environmentUnavailableTitle({ label: "本机", reconnecting: true })).toBe(
      "本机 已断线，正在重新连接",
    );
    expect(environmentUnavailableTitle({ label: "本机", reconnecting: false })).toBe("本机 已断线");
  });

  it("names the state with the same word as the sidebar banner", () => {
    const banner = resolveSidebarOfflineBanner({
      visibleThreads: [{ environmentId: "env-1" as never }],
      disconnectedEnvironmentIds: new Set(["env-1" as never]),
      environmentLabelById: new Map(),
    });
    const title = environmentUnavailableTitle({ label: "本机", reconnecting: true });
    expect(banner?.message).toContain("已断线");
    expect(title).toContain("已断线");
    expect(title).not.toContain("离线");
  });
});
