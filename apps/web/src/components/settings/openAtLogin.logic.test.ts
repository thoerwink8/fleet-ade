import { describe, expect, it } from "vite-plus/test";

import {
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
});
