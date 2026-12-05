import { describe, expect, it, vi } from "vite-plus/test";

import {
  coalesceCalls,
  openAtLoginChangeFailed,
  openAtLoginDescription,
  showsOpenAtLoginRow,
} from "./openAtLogin.logic";

describe("open at login row", () => {
  it("hides on Linux and while the state is unknown, and stays visible but explained elsewhere", () => {
    expect(showsOpenAtLoginRow(undefined)).toBe(false);
    expect(showsOpenAtLoginRow({ enabled: false, unavailable: "platform" })).toBe(false);
    expect(showsOpenAtLoginRow({ enabled: false, unavailable: "unpackaged" })).toBe(true);
    expect(showsOpenAtLoginRow({ enabled: false, unavailable: "portable" })).toBe(true);
    expect(showsOpenAtLoginRow({ enabled: true, unavailable: null })).toBe(true);
  });

  it("explains why a development or portable build cannot change it", () => {
    expect(openAtLoginDescription({ enabled: false, unavailable: "unpackaged" })).toContain(
      "开发版",
    );
    expect(openAtLoginDescription({ enabled: false, unavailable: "portable" })).toContain("便携版");
    expect(openAtLoginDescription({ enabled: false, unavailable: null })).toContain("系统登录项");
  });

  it("counts a change the system did not take as failed", () => {
    expect(openAtLoginChangeFailed(true, { enabled: true, unavailable: null })).toBe(false);
    expect(openAtLoginChangeFailed(true, { enabled: false, unavailable: null })).toBe(true);
    expect(openAtLoginChangeFailed(false, { enabled: true, unavailable: null })).toBe(true);
  });

  it("serves a burst of focus and visibility events with one read", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const refreshSoon = coalesceCalls(run, 150);
      refreshSoon.call();
      vi.advanceTimersByTime(40);
      refreshSoon.call();
      vi.advanceTimersByTime(149);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run).toHaveBeenCalledTimes(1);
      refreshSoon.call();
      refreshSoon.cancel();
      vi.advanceTimersByTime(1000);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
