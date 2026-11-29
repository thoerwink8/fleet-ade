import {
  ThreadId,
  type ChildSummaryListItem,
  type ChildSummaryStreamEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import {
  applyCommandChildrenEvent,
  commandChildrenList,
  EMPTY_COMMAND_CHILDREN,
  foldCommandChildren,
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

const snapshot = (...rows: ChildSummaryListItem[]): ChildSummaryStreamEvent => ({
  _tag: "snapshot",
  rows,
});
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

describe("command children snapshot frames", () => {
  const run = (events: ReadonlyArray<ChildSummaryStreamEvent>) =>
    Stream.runCollect(foldCommandChildren(Stream.fromIterable(events))).pipe(
      Effect.map((out) => [...out].map((list) => list.map((row) => row.threadId))),
    );

  it.effect(
    "drops a row the server no longer lists after a reconnect replays a smaller snapshot",
    () =>
      Effect.gen(function* () {
        // a and b arrive, the link drops while b is deleted, and the new session's snapshot has only a.
        const frames = yield* run([
          snapshot(item("a"), item("b", { createdAtMs: 2 })),
          snapshot(item("a")),
        ]);
        expect(frames).toEqual([["a", "b"], ["a"]]);
      }),
  );

  it.effect("takes a snapshot's row even when its revision restarted lower", () =>
    Effect.gen(function* () {
      const frames = yield* run([
        snapshot(item("a", { revision: 5, reason: "旧" })),
        snapshot(item("a", { revision: 1, reason: "新" })),
      ]);
      expect(frames).toHaveLength(2);
      const state = applyCommandChildrenEvent(
        fold([snapshot(item("a", { revision: 5, reason: "旧" }))]),
        snapshot(item("a", { revision: 1, reason: "新" })),
      );
      expect(commandChildrenList(state)[0]?.reason).toBe("新");
    }),
  );

  it.effect("says an empty list for no children, and nothing before the first frame", () =>
    Effect.gen(function* () {
      expect(yield* run([])).toEqual([]);
      expect(yield* run([snapshot()])).toEqual([[]]);
    }),
  );

  it.effect("does not emit again for a replayed row at the same revision", () =>
    Effect.gen(function* () {
      const frames = yield* run([snapshot(item("a")), upsert(item("a"))]);
      expect(frames).toEqual([["a"]]);
    }),
  );
});
