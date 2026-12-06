import { describe, expect, it } from "vite-plus/test";
import { queuedStatusLineLabel } from "./threadStatusLine.logic";

describe("queuedStatusLineLabel", () => {
  it("says 结束后再发 for a message queued behind a turn in progress", () => {
    for (const status of ["preparing", "starting", "running", "waiting"]) {
      expect(queuedStatusLineLabel({ latestRunStatus: "queued", runtime: { status } })).toBe(
        "结束后再发",
      );
    }
  });

  it("keeps 等空位 for a run waiting on a concurrency slot", () => {
    expect(
      queuedStatusLineLabel({
        latestRunStatus: "queued",
        runtime: { status: "starting", awaitingSlot: true },
      }),
    ).toBe("等空位");
    expect(
      queuedStatusLineLabel({ latestRunStatus: "queued", runtime: { status: "queued" } }),
    ).toBe("等空位");
    expect(queuedStatusLineLabel({ latestRunStatus: "queued", runtime: null })).toBe("等空位");
  });

  it("shows nothing when nothing is queued", () => {
    expect(
      queuedStatusLineLabel({ latestRunStatus: "running", runtime: { status: "running" } }),
    ).toBe(null);
  });
});
