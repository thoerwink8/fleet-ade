import {
  ThreadId,
  type ChildSummaryListItem,
  type ChildSummaryStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyCommandChildrenEvent,
  commandChildrenList,
  EMPTY_COMMAND_CHILDREN,
} from "./commandChildren.ts";

const PARENT = ThreadId.make("parent");

function item(id: string, patch: Partial<ChildSummaryListItem> = {}): ChildSummaryListItem {
  return {
    threadId: ThreadId.make(id),
    parentThreadId: PARENT,
    revision: 1,
    phase: "在做",
    reason: "在跑",
    conclusion: null,
    needsYou: false,
    activity: "",
    goalSummary: "",
    grandchildCount: 0,
    grandchildNote: null,
    createdAtMs: 1,
    updatedAt: "2026-11-28T08:00:00.000Z",
    ...patch,
  };
}

const upsert = (row: ChildSummaryListItem): ChildSummaryStreamEvent => ({ _tag: "upsert", row });
const deleted = (id: string): ChildSummaryStreamEvent => ({
  _tag: "deleted",
  threadId: ThreadId.make(id),
  parentThreadId: PARENT,
});

function fold(events: ReadonlyArray<ChildSummaryStreamEvent>) {
  return events.reduce(applyCommandChildrenEvent, EMPTY_COMMAND_CHILDREN);
}

describe("command children stream fold", () => {
  it("changes the row when the server pushes an upsert for it", () => {
    const state = fold([
      upsert(item("a")),
      upsert(
        item("a", {
          revision: 2,
          phase: "卡住",
          reason: "等你批准：rm -rf dist",
          needsYou: true,
        }),
      ),
    ]);
    const [row] = commandChildrenList(state);
    expect(commandChildrenList(state)).toHaveLength(1);
    expect(row).toMatchObject({ revision: 2, needsYou: true });
  });

  it("drops a row when the server pushes deleted, and ignores a delete of an unknown row", () => {
    const state = fold([upsert(item("a")), upsert(item("b", { createdAtMs: 2 }))]);
    expect(
      commandChildrenList(applyCommandChildrenEvent(state, deleted("a"))).map((r) => r.threadId),
    ).toEqual(["b"]);
    expect(applyCommandChildrenEvent(state, deleted("zzz"))).toBe(state);
  });

  it("does not let a late, older revision undo a newer one", () => {
    const newer = fold([upsert(item("a", { revision: 3, reason: "已合并" }))]);
    const after = applyCommandChildrenEvent(newer, upsert(item("a", { revision: 2 })));
    expect(after).toBe(newer);
  });

  it("keeps all 51 children of a snapshot, oldest first", () => {
    const events = Array.from({ length: 51 }, (_, index) =>
      upsert(item(`c-${String(50 - index).padStart(2, "0")}`, { createdAtMs: 50 - index })),
    );
    const list = commandChildrenList(fold(events));
    expect(list).toHaveLength(51);
    expect(list[0]?.createdAtMs).toBe(0);
    expect(list.at(-1)?.createdAtMs).toBe(50);
  });
});
