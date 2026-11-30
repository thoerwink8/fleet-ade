import type { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadHeaderRelations } from "./threadHeaderRelations.logic";

const source = "source" as ThreadId;

function projection(
  runs: ReadonlyArray<{ id: string; ordinal: number; status: string }>,
  relationshipToParent: "fork" | "subagent" | null = "fork",
) {
  return {
    thread: {
      lineage: { parentThreadId: source, relationshipToParent },
      forkedFrom: null,
    },
    runs,
  } as never;
}

const resolve = (
  overrides: Partial<Parameters<typeof resolveThreadHeaderRelations>[0]> & {
    projection: Parameters<typeof resolveThreadHeaderRelations>[0]["projection"];
  },
) =>
  resolveThreadHeaderRelations({
    isHidden: () => false,
    titleOf: () => "Source",
    merging: false,
    ...overrides,
  });

describe("resolveThreadHeaderRelations", () => {
  it("shows nothing when the thread is not a fork", () => {
    expect(resolve({ projection: projection([], "subagent") })).toBeNull();
    expect(resolve({ projection: null })).toBeNull();
  });

  it("lets a fork with a finished run merge back into that run", () => {
    expect(
      resolve({ projection: projection([{ id: "run", ordinal: 1, status: "completed" }]) }),
    ).toEqual({
      parent: { threadId: source, title: "Source" },
      merge: { runId: "run", disabled: false, hint: "把这个会话合并回 Source" },
    });
  });

  it("disables merging with a reason while the fork has no run", () => {
    expect(resolve({ projection: projection([]) })?.merge).toEqual({
      runId: null,
      disabled: true,
      hint: "请先在这个分叉中完成一次运行，再合并回去",
    });
  });

  it("disables merging while a newer run is still going", () => {
    expect(
      resolve({
        projection: projection([
          { id: "old", ordinal: 1, status: "completed" },
          { id: "new", ordinal: 2, status: "running" },
        ]),
      })?.merge,
    ).toMatchObject({ runId: null, disabled: true });
  });

  it("disables merging while a merge is in flight", () => {
    expect(
      resolve({
        merging: true,
        projection: projection([{ id: "run", ordinal: 1, status: "completed" }]),
      })?.merge,
    ).toMatchObject({ runId: "run", disabled: true, hint: "正在合并回原会话" });
  });

  it("leaves the title out when the parent is hidden", () => {
    expect(
      resolve({
        isHidden: () => true,
        projection: projection([{ id: "run", ordinal: 1, status: "completed" }]),
      }),
    ).toMatchObject({
      parent: { threadId: source, title: null },
      merge: { disabled: false, hint: "把这个会话合并回原会话" },
    });
  });

  it("leaves the title out when the parent's title is unknown", () => {
    expect(
      resolve({ titleOf: () => undefined, projection: projection([]) })?.parent.title,
    ).toBeNull();
  });
});
