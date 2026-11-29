import { ThreadId, type ChildSummaryListItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  childCorrectionDisabledReason,
  presentChildActivity,
  resolveChildPreviewTarget,
} from "./childActivity.logic";

let revision = 0;
function child(
  patch: Partial<ChildSummaryListItem> &
    Pick<ChildSummaryListItem, "threadId" | "phase" | "updatedAt">,
): ChildSummaryListItem {
  revision += 1;
  return {
    parentThreadId: ThreadId.make("parent"),
    reason: "",
    conclusion: null,
    needsYou: false,
    activity: "正在检查",
    goalSummary: "完成子任务",
    grandchildCount: 0,
    grandchildNote: null,
    createdAtMs: 1,
    ...patch,
    revision,
  };
}

describe("presentChildActivity", () => {
  it("sorts 卡住, 在做, 做完 by recent activity and repeats no repo on a continuous run", () => {
    const model = presentChildActivity(
      [
        child({
          threadId: ThreadId.make("done"),
          phase: "做完",
          updatedAt: "2026-11-29T04:00:00Z",
          repo: "one/two",
        }),
        child({
          threadId: ThreadId.make("old-running"),
          phase: "在做",
          updatedAt: "2026-11-29T01:00:00Z",
          repo: "one/two",
        }),
        child({
          threadId: ThreadId.make("stuck"),
          phase: "卡住",
          updatedAt: "2026-11-29T02:00:00Z",
          repo: "three/four",
          needsYou: true,
        }),
        child({
          threadId: ThreadId.make("new-running"),
          phase: "在做",
          updatedAt: "2026-11-29T03:00:00Z",
          repo: "one/two",
        }),
      ],
      null,
    );
    expect(model.rows.map((row) => row.item.threadId)).toEqual([
      "stuck",
      "new-running",
      "old-running",
      "done",
    ]);
    expect(model.rows.map((row) => row.showRepo)).toEqual([true, true, false, false]);
    expect(model.runningCount).toBe(2);
    expect(model.needsYouCount).toBe(1);
  });

  it("filters rows but keeps aggregate counts from all children", () => {
    const model = presentChildActivity(
      [
        child({
          threadId: ThreadId.make("one"),
          phase: "在做",
          updatedAt: "2026-11-29T01:00:00Z",
          repo: "one/two",
        }),
        child({
          threadId: ThreadId.make("two"),
          phase: "卡住",
          updatedAt: "2026-11-29T02:00:00Z",
          repo: "three/four",
          needsYou: true,
        }),
      ],
      "one/two",
    );
    expect(model.rows.map((row) => row.item.threadId)).toEqual(["one"]);
    expect(model.repos).toEqual(["one/two", "three/four"]);
    expect(model.needsYouCount).toBe(1);
  });

  it("reads an issue number from the branch without inventing one", () => {
    const model = presentChildActivity(
      [
        child({
          threadId: ThreadId.make("one"),
          phase: "做完",
          updatedAt: "2026-11-29T01:00:00Z",
          branch: "fix/113-child-activity",
        }),
        child({
          threadId: ThreadId.make("two"),
          phase: "做完",
          updatedAt: "2026-11-29T02:00:00Z",
          branch: "main",
        }),
      ],
      null,
    );
    expect(model.rows.map((row) => row.issueNumber)).toEqual([null, 113]);
  });
});

describe("preview subscription target", () => {
  it("subscribes only while a row is open and releases the moment it closes", () => {
    expect(resolveChildPreviewTarget(null, "child-1", false)).toBeNull();
    expect(resolveChildPreviewTarget(null, "child-1", true)).toBe("child-1");
    expect(resolveChildPreviewTarget("child-1", "child-1", false)).toBeNull();
    expect(resolveChildPreviewTarget("child-1", "child-2", true)).toBe("child-2");
    expect(resolveChildPreviewTarget("child-2", "child-1", false)).toBe("child-2");
  });
});

describe("childCorrectionDisabledReason", () => {
  it("keeps rows readable but disables correction without operate permission or after stop", () => {
    expect(childCorrectionDisabledReason(false, "running")).toBe("没有这条子会话的写权限");
    for (const status of ["cancelled", "interrupted", "rolled_back"]) {
      expect(childCorrectionDisabledReason(true, status)).toBe("这条已经停了");
    }
    expect(childCorrectionDisabledReason(true, "running")).toBeNull();
    expect(childCorrectionDisabledReason(true, "completed")).toBeNull();
    expect(childCorrectionDisabledReason(true, null)).toBeNull();
  });
});
