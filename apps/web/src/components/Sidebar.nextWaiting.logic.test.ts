import { describe, expect, it } from "vite-plus/test";

import { resolveNextWaitingThreadKey } from "./Sidebar.nextWaiting.logic";

const next = (orderedKeys: string[], waiting: string[], currentKey: string): string | null =>
  resolveNextWaitingThreadKey({ orderedKeys, waitingKeys: new Set(waiting), currentKey });

describe("resolveNextWaitingThreadKey", () => {
  it.each([
    ["the next waiting row below the current one", ["a", "b", "c", "d"], ["a", "c", "d"], "a", "c"],
    ["skips rows that are not waiting", ["a", "b", "c"], ["a", "c"], "a", "c"],
    ["wraps to the first waiting row above the last one", ["a", "b", "c"], ["a", "b"], "b", "a"],
    [
      "from a row outside 等你处理, the first waiting row below it",
      ["a", "b", "c"],
      ["a", "c"],
      "b",
      "c",
    ],
    [
      "from an open thread the filter hides, the first waiting row",
      ["a", "b"],
      ["a", "b"],
      "gone",
      "a",
    ],
    [
      "from a nested child thread without a row, the first waiting row",
      ["a", "b"],
      ["b", "child"],
      "child",
      "b",
    ],
    ["never picks a child thread without a row", ["a", "b"], ["a", "child"], "a", null],
    ["nothing else waiting", ["a", "b"], ["a"], "a", null],
    ["nothing waiting at all", ["a", "b"], [], "a", null],
    ["an empty sidebar", [], [], "a", null],
  ])("%s", (_name, orderedKeys, waiting, currentKey, expected) => {
    expect(next(orderedKeys, waiting, currentKey)).toBe(expected);
  });
});
