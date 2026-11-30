import { ScheduledTaskId, ThreadId, type ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentScheduledGroup } from "./threadDetailsScheduled.logic";

const threadId = ThreadId.make("thread");

function task(patch: Omit<Partial<ScheduledTask>, "id"> & { readonly id: string }): ScheduledTask {
  return {
    threadId,
    title: "Daily review",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    nextRunAt: "2026-11-28T08:05:00.000Z",
    lastRunStatus: "never",
    ...patch,
    id: ScheduledTaskId.make(patch.id),
  } as ScheduledTask;
}

const present = (tasks: ReadonlyArray<ScheduledTask> | undefined, error: string | null = null) =>
  presentScheduledGroup({ tasks, threadId, error, timeZone: "UTC" });

describe("presentScheduledGroup", () => {
  it("has no group when this session has no scheduled task, however many belong to others", () => {
    expect(present(undefined)).toBeNull();
    expect(present([])).toBeNull();
    expect(present([task({ id: "other", threadId: ThreadId.make("other") })])).toBeNull();
    expect(present([task({ id: "unbound", threadId: null })])).toBeNull();
  });

  it("keeps the group when the list failed to load, so the failure is not mistaken for none", () => {
    expect(present([], "offline")).toEqual({ rows: [], loadError: "offline" });
  });

  it("writes the title and the next run for an enabled task, only for this session", () => {
    const group = present([task({ id: "a" }), task({ id: "b", threadId: ThreadId.make("other") })]);
    expect(group?.rows).toEqual([
      {
        id: "a",
        title: "Daily review",
        enabled: true,
        detail: { kind: "next", at: "2026-11-28T08:05:00.000Z" },
      },
    ]);
  });

  it("writes 已暂停 for a paused task even when a next run is still stored", () => {
    const row = present([task({ id: "a", enabled: false })])?.rows[0];
    expect(row?.enabled).toBe(false);
    expect(row?.detail).toEqual({ kind: "paused" });
  });

  it("falls back to the schedule when an enabled task has no next run", () => {
    const row = present([
      task({
        id: "a",
        nextRunAt: null,
        schedule: { type: "webhook" } as ScheduledTask["schedule"],
      }),
    ])?.rows[0];
    expect(row?.detail).toEqual({ kind: "schedule", text: "收到 webhook 时" });
  });
});
