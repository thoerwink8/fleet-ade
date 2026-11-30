import type { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadHeaderMenu,
  resolveThreadHeaderRelations,
} from "./threadHeaderRelations.logic";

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

describe("resolveThreadHeaderMenu", () => {
  const current = "current" as ThreadId;
  const shell = (
    id: string,
    over: {
      parent?: string | null;
      relation?: "fork" | "subagent" | null;
      sideChat?: boolean;
      title?: string;
      forkedFromRun?: string;
    } = {},
  ) =>
    ({
      id,
      title: over.title ?? `T-${id}`,
      lineage: {
        parentThreadId: over.parent === undefined ? current : over.parent,
        relationshipToParent: over.relation === undefined ? "fork" : over.relation,
        rootThreadId: current,
        ...(over.sideChat === undefined ? {} : { sideChat: over.sideChat }),
      },
      forkedFrom:
        over.forkedFromRun === undefined ? null : { type: "run", threadId: over.forkedFromRun },
    }) as never;
  const menu = (
    overrides: Partial<Parameters<typeof resolveThreadHeaderMenu>[0]> = {},
  ): ReturnType<typeof resolveThreadHeaderMenu> =>
    resolveThreadHeaderMenu({
      threadId: current,
      projection: projection([], null),
      shells: [],
      archivedShells: [],
      isHidden: () => false,
      titleOf: () => "Source",
      merging: false,
      canDetach: false,
      detaching: false,
      ...overrides,
    });

  it("shows nothing without a parent, a fork or a session to disconnect", () => {
    expect(menu()).toBeNull();
    expect(menu({ projection: null })).toBeNull();
    // A subagent has a parent but no way back to it, and side chats and subagents are not forks.
    expect(
      menu({
        projection: projection([], "subagent"),
        shells: [
          shell("sub", { relation: "subagent" }),
          shell("side", { sideChat: true }),
          shell("other", { parent: "elsewhere" }),
        ],
      }),
    ).toBeNull();
  });

  it("shows on a non-fork that has forks, listing them without side chats or subagents", () => {
    const result = menu({
      shells: [
        shell("a", { title: "Alpha" }),
        shell("side", { sideChat: true }),
        shell("sub", { relation: "subagent" }),
        shell("other", { parent: "elsewhere" }),
        shell("b", { title: "Beta" }),
      ],
    });
    expect(result?.parent).toBeNull();
    expect(result?.merge).toBeNull();
    expect(result?.detach).toBeNull();
    expect(result?.forks).toEqual([
      { threadId: "a", title: "Alpha" },
      { threadId: "b", title: "Beta" },
    ]);
  });

  it("counts a thread forked from a run of this thread, and hides hidden forks", () => {
    const result = menu({
      shells: [
        shell("viaRun", { parent: "elsewhere", forkedFromRun: current }),
        shell("gone", { title: "Hidden" }),
        shell("moved", { parent: current, forkedFromRun: "elsewhere" }),
      ],
      isHidden: (id) => id === "gone",
    });
    expect(result?.forks.map((fork) => fork.threadId)).toEqual(["viaRun"]);
  });

  it("falls back to a placeholder title for an untitled fork", () => {
    expect(menu({ shells: [shell("a", { title: "" })] })?.forks).toEqual([
      { threadId: "a", title: "未命名会话" },
    ]);
  });

  it("shows only the disconnect item when that is all there is", () => {
    const result = menu({ canDetach: true });
    expect(result).toEqual({
      parent: null,
      merge: null,
      forks: [],
      archivedForks: [],
      detach: { disabled: false },
    });
  });

  it("disables disconnect while it runs", () => {
    expect(menu({ canDetach: true, detaching: true })?.detach).toEqual({ disabled: true });
  });

  it("keeps the parent and merge items on a fork and adds the rest", () => {
    const result = menu({
      projection: projection([{ id: "run", ordinal: 1, status: "completed" }]),
      shells: [shell("a")],
      canDetach: true,
    });
    expect(result?.parent).toEqual({ threadId: source, title: "Source" });
    expect(result?.merge).toMatchObject({ runId: "run", disabled: false });
    expect(result?.forks).toHaveLength(1);
    expect(result?.detach).toEqual({ disabled: false });
  });

  it("lists archived forks apart from the live ones, with the same fork rules", () => {
    const result = menu({
      shells: [shell("live", { title: "Live" })],
      archivedShells: [
        shell("old", { title: "Old" }),
        shell("oldViaRun", { parent: "elsewhere", forkedFromRun: current, title: "Old via run" }),
        shell("oldSide", { sideChat: true }),
        shell("oldSub", { relation: "subagent" }),
        shell("oldOther", { parent: "elsewhere" }),
        shell("oldHidden", { title: "Hidden" }),
        shell("live", { title: "Live again" }),
      ],
      isHidden: (id) => id === "oldHidden",
    });
    expect(result?.forks).toEqual([{ threadId: "live", title: "Live" }]);
    expect(result?.archivedForks).toEqual([
      { threadId: "old", title: "Old" },
      { threadId: "oldViaRun", title: "Old via run" },
    ]);
  });

  it("shows the menu for a thread whose only forks are archived", () => {
    expect(menu({ archivedShells: [shell("old")] })?.archivedForks).toEqual([
      { threadId: "old", title: "T-old" },
    ]);
    expect(menu({ archivedShells: [] })).toBeNull();
  });
});
