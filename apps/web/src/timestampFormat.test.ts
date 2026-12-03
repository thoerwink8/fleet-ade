import { describe, expect, it } from "vite-plus/test";

import {
  formatDayAwareTimestamp,
  formatRelativeTimeColumnLabel,
  formatRelativeTimeLabel,
  formatUpcomingTimestamp,
} from "./timestampFormat";

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /明天/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^明天 /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^昨天 /,
    );
  });
});

describe("relative time labels", () => {
  const then = "2026-07-01T00:00:00.000Z";
  const after = (ms: number) => Date.parse(then) + ms;

  it.each([
    { elapsed: 59_999, label: "刚刚", column: "刚刚" },
    { elapsed: 60_000, label: "1 分钟前", column: "1 分钟" },
    { elapsed: 3_599_999, label: "59 分钟前", column: "59 分钟" },
    { elapsed: 3_600_000, label: "1 小时前", column: "1 小时" },
    { elapsed: 86_399_999, label: "23 小时前", column: "23 小时" },
    { elapsed: 86_400_000, label: "1 天前", column: "1 天" },
  ])("after $elapsed ms: $label, and $column in a list column", ({ elapsed, label, column }) => {
    expect(formatRelativeTimeLabel(then, after(elapsed))).toBe(label);
    expect(formatRelativeTimeColumnLabel(then, after(elapsed))).toBe(column);
  });

  it("gives an unreadable timestamp no label", () => {
    expect(formatRelativeTimeColumnLabel("not a date", after(0))).toBe("");
  });
});
