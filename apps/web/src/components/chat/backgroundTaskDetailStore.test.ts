import { beforeEach, expect, it } from "vite-plus/test";

import { selectOpenDetailRow, useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";

const store = () => useBackgroundTaskDetailStore.getState();
const openRow = (threadKey: string) => selectOpenDetailRow(threadKey)(store());

beforeEach(() => {
  useBackgroundTaskDetailStore.setState({ open: null, reveal: null });
});

it("opens, closes and opens again; a second click on the same row closes it", () => {
  store().toggle("a", "child:1");
  expect(openRow("a")).toBe("child:1");
  store().close("a");
  expect(openRow("a")).toBeNull();
  store().toggle("a", "child:1");
  expect(openRow("a")).toBe("child:1");
  store().toggle("a", "child:1");
  expect(openRow("a")).toBeNull();
  store().toggle("a", "child:1");
  expect(openRow("a")).toBe("child:1");
});

it("holds one open row: another row replaces it", () => {
  store().toggle("a", "child:1");
  store().toggle("a", "subagent:2");
  expect(openRow("a")).toBe("subagent:2");
});

it("is not open for another session, and a session's close leaves another session's pane alone", () => {
  store().toggle("a", "child:1");
  expect(openRow("b")).toBeNull();
  store().close("b");
  expect(openRow("a")).toBe("child:1");
  store().close("a");
  expect(openRow("a")).toBeNull();
});

it("keeps state identity when closing what is already closed", () => {
  const before = store();
  store().close("a");
  expect(store()).toBe(before);
});

it("holds a reveal request until the section takes it, once, and only for its own session", () => {
  store().requestReveal("a");
  expect(store().takeReveal("b")).toBe(false);
  expect(store().takeReveal("a")).toBe(true);
  expect(store().takeReveal("a")).toBe(false);
});
