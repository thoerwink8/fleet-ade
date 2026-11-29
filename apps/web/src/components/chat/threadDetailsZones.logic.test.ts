import { describe, expect, it } from "vite-plus/test";

import { resolveThreadDetailsZones, THREAD_DETAILS_ZONE_ORDER } from "./threadDetailsZones.logic";

describe("thread details zones", () => {
  it("orders the four zones: tasks, changes, context, computer and worktree", () => {
    expect(THREAD_DETAILS_ZONE_ORDER).toEqual(["tasks", "changes", "context", "machine"]);
    expect(
      resolveThreadDetailsZones({ machine: true, context: true, changes: true, tasks: true }),
    ).toEqual(["tasks", "changes", "context", "machine"]);
  });

  it("drops a zone with nothing to show and keeps the order of the rest", () => {
    expect(
      resolveThreadDetailsZones({ machine: true, context: false, changes: true, tasks: false }),
    ).toEqual(["changes", "machine"]);
  });
});
