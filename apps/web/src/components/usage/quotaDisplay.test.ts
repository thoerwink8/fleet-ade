import { describe, expect, it } from "vite-plus/test";

import { formatQuotaReset, quotaGroupHeadings } from "./quotaDisplay";

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(y, mo - 1, d, h, mi, s);

describe("formatQuotaReset", () => {
  it("drops the year and seconds for the current year", () => {
    const iso = local(2026, 12, 17, 3, 8, 36).toISOString();
    expect(formatQuotaReset(iso, local(2026, 12, 8))).toBe("12/17 03:08");
  });
  it("keeps the year when it is not the current one", () => {
    const iso = local(2027, 1, 3, 23, 59, 59).toISOString();
    expect(formatQuotaReset(iso, local(2026, 12, 8))).toBe("2027/1/3 23:59");
  });
  it("returns text that is not a date unchanged", () => {
    expect(formatQuotaReset("明天", local(2026, 12, 8))).toBe("明天");
  });
});

describe("quotaGroupHeadings", () => {
  const group = (name: string, account?: string) => ({
    name,
    ...(account ? { account } : {}),
    windows: [],
  });
  it("leaves unique names alone, even with an account", () => {
    expect(quotaGroupHeadings([group("Cursor", "a"), group("Grok", "b")])).toEqual([
      "Cursor",
      "Grok",
    ]);
  });
  it("adds the account to same-named groups", () => {
    expect(
      quotaGroupHeadings([group("WorkBuddy", "u1"), group("WorkBuddy", "u2"), group("Devin")]),
    ).toEqual(["WorkBuddy · u1", "WorkBuddy · u2", "Devin"]);
  });
  it("numbers same-named groups that have no account or the same one", () => {
    expect(quotaGroupHeadings([group("商汤小浣熊"), group("商汤小浣熊")])).toEqual([
      "商汤小浣熊 1",
      "商汤小浣熊 2",
    ]);
    expect(quotaGroupHeadings([group("A", "x"), group("A", "x"), group("A", "y")])).toEqual([
      "A · x 1",
      "A · x 2",
      "A · y",
    ]);
  });
});
