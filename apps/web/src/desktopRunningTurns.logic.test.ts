import { describe, expect, it } from "vite-plus/test";

import { runningTurnTitles } from "./desktopRunningTurns.logic";

const thread = (title: string, status: string | null, archivedAt: string | null = null) => ({
  title,
  archivedAt,
  runtime: status === null ? null : ({ status } as never),
});

describe("runningTurnTitles", () => {
  it("lists the sessions with a turn in progress and skips the rest", () => {
    expect(
      runningTurnTitles([
        thread("跑着", "running"),
        thread("准备中", "preparing"),
        thread("等空位", "queued"),
        thread("空闲", "idle"),
        thread("出错了", "failed"),
        thread("没跑过", null),
        thread("已归档", "running", "2026-01-01T00:00:00Z"),
      ]),
    ).toEqual(["跑着", "准备中"]);
  });

  it("names a session without a title", () => {
    expect(runningTurnTitles([thread("  ", "starting")])).toEqual(["未命名会话"]);
  });
});
