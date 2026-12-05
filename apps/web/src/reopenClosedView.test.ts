import { DEFAULT_CLIENT_SETTINGS, type ScopedThreadRef } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ClosedViewEntry,
  migrateClosedViewState,
  useClosedViewStore,
} from "./closedViewStore";
import { __setClientSettingsForTests } from "./hooks/useSettings";
import {
  planNextReopen,
  type ReopenOwnerState,
  type ReopenThreadDeps,
  reopenClosedThread,
  reopenClosedView,
} from "./reopenClosedView";
import {
  hostRightPanel,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

function panelTab(entry: ClosedViewEntry | null | undefined) {
  if (entry?.kind !== "panel-tab") throw new Error("expected a panel tab entry");
  return entry;
}

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
});

describe("reopenClosedView", () => {
  it.each([
    { relativePath: "src/app.ts", line: 18, folderTrail: undefined },
    { relativePath: "apps", line: null, folderTrail: "apps/web/src" },
    { relativePath: "", line: null, folderTrail: "apps/web/src" },
  ])(
    "restores the captured file or folder tab at '$relativePath'",
    async ({ relativePath, line, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      if (folderTrail === undefined) panels.openFile(threadRef, relativePath, line ?? undefined);
      else {
        panels.openFile(threadRef, folderTrail);
        panels.navigateFolder(threadRef, `file:${folderTrail}`, relativePath, folderTrail);
      }
      const expected =
        relativePath === ""
          ? { kind: "files", id: "files", folderTrail }
          : {
              kind: "file",
              id: `file:${relativePath}`,
              relativePath,
              revealLine: line,
              revealRequestId: 1,
              ...(folderTrail === undefined ? {} : { folderTrail }),
            };
      const before = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(before.surfaces).toEqual([expected]);
      panels.closeSurface(threadRef, expected.id);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
      ).toEqual([]);
      const entries = useClosedViewStore.getState().entries;
      expect(entries).toEqual([
        { id: expect.any(String), kind: "panel-tab", threadRef, surface: expected },
      ]);
      const reopened = await reopenClosedView(panelTab(entries[0]), { workspaceAvailable: true });
      expect(reopened).toBe(true);
      const state = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(state.isOpen).toBe(true);
      expect(state.activeSurfaceId).toBe(expected.id);
      expect(state.surfaces).toEqual([expected]);
    },
  );

  it.each([
    { hosted: false, folderTrail: "packages/contracts/src" },
    { hosted: false, folderTrail: undefined },
    { hosted: true, folderTrail: "packages/contracts/src" },
    { hosted: true, folderTrail: undefined },
  ])(
    "preserves a hidden root tab with trail $folderTrail (hosted: $hosted)",
    async ({ hosted, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      panels.openFile(threadRef, "apps/web/src");
      panels.navigateFolder(threadRef, "file:apps/web/src", "", "apps/web/src");
      panels.closeSurface(threadRef, "files");
      const entry = useClosedViewStore.getState().entries[0]!;
      const hostRef = hosted
        ? { ...threadRef, threadId: "host" as ScopedThreadRef["threadId"] }
        : threadRef;
      const unhost = hosted ? hostRightPanel(threadRef, hostRef) : undefined;
      try {
        if (folderTrail === undefined) panels.open(threadRef, "files");
        else {
          panels.openFile(threadRef, folderTrail);
          panels.navigateFolder(threadRef, `file:${folderTrail}`, "", folderTrail);
        }
        panels.close(threadRef);
        const before = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(before.isOpen).toBe(false);
        const plan = planNextReopen([entry], () => ({
          environmentKnown: true,
          catalogReady: true,
          ownerExists: true,
          sideChatExists: true,
          shellLive: true,
          panel: before,
        }));
        expect(plan.restore).toBe(entry);
        expect(await reopenClosedView(panelTab(plan.restore), { workspaceAvailable: true })).toBe(
          true,
        );
        const after = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(after.isOpen).toBe(true);
        expect(after.activeSurfaceId).toBe("files");
        expect(after.surfaces).toEqual([
          { kind: "files", id: "files", ...(folderTrail === undefined ? {} : { folderTrail }) },
        ]);
      } finally {
        unhost?.();
      }
    },
  );

  it("does not reopen workspace tabs without an available project", async () => {
    const options = { workspaceAvailable: false };
    for (const surface of [
      { kind: "files", id: "files", folderTrail: "apps/web/src" },
      {
        kind: "file",
        id: "file:src/app.ts",
        relativePath: "src/app.ts",
        revealLine: null,
        revealRequestId: 0,
      },
      {
        kind: "file",
        id: "file:apps",
        relativePath: "apps",
        revealLine: null,
        revealRequestId: 1,
        folderTrail: "apps/web/src",
      },
    ] as const) {
      expect(await reopenClosedView({ kind: "panel-tab", threadRef, surface }, options)).toBe(
        false,
      );
    }
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([]);
  });
});

describe("planNextReopen", () => {
  const entries: ClosedViewEntry[] = [
    { id: "a", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } },
    { id: "b", kind: "panel-tab", threadRef, surface: { kind: "files", id: "files" } },
  ];
  const known: ReopenOwnerState = {
    environmentKnown: true,
    catalogReady: true,
    ownerExists: true,
    sideChatExists: true,
    shellLive: true,
    panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
  };
  const openDiff: ThreadRightPanelState = {
    isOpen: true,
    activeSurfaceId: "diff",
    surfaces: [{ kind: "diff", id: "diff" }],
  };

  it.each([
    ["restores the newest entry", [known, known], [], "a"],
    [
      "drops a removed environment once the catalog is ready",
      [{ ...known, environmentKnown: false }, known],
      ["a"],
      "b",
    ],
    [
      "waits for the catalog before dropping",
      [{ ...known, environmentKnown: false, catalogReady: false }, known],
      [],
      null,
    ],
    [
      "skips but keeps a thread deleted from a live shell",
      [{ ...known, ownerExists: false }, known],
      [],
      "b",
    ],
    [
      "skips but keeps a side chat deleted from a live shell",
      [{ ...known, sideChatExists: false }, known],
      [],
      "b",
    ],
    [
      "waits when a cached shell lacks the side chat",
      [{ ...known, sideChatExists: false, shellLive: false }, known],
      [],
      null,
    ],
    [
      "waits when a cached shell lacks the thread",
      [{ ...known, ownerExists: false, shellLive: false }, known],
      [],
      null,
    ],
    ["drops a tab that is already open", [{ ...known, panel: openDiff }, known], ["a"], "b"],
    [
      "restores a tab whose panel is hidden",
      [{ ...known, panel: { ...openDiff, isOpen: false } }],
      [],
      "a",
    ],
  ] as const)("%s", (_name, owners, dropped, restored) => {
    const plan = planNextReopen(
      entries.slice(0, owners.length),
      (e) => owners[entries.indexOf(e)]!,
    );
    expect(plan.drop.map((e) => e.id)).toEqual(dropped);
    expect(plan.restore?.id ?? null).toBe(restored);
  });
});

describe("closed thread history", () => {
  const other = { environmentId: "local", threadId: "thread-2" } as ScopedThreadRef;
  const known: ReopenOwnerState = {
    environmentKnown: true,
    catalogReady: true,
    ownerExists: false,
    sideChatExists: true,
    shellLive: true,
    panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
  };

  it("records threads and panel tabs in one newest-first order", () => {
    const store = useClosedViewStore.getState();
    store.remember({ kind: "thread", threadRef, title: "first" });
    store.remember({ kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } });
    store.remember({ kind: "thread", threadRef: other, title: "second" });
    expect(useClosedViewStore.getState().entries.map((e) => e.kind)).toEqual([
      "thread",
      "panel-tab",
      "thread",
    ]);
  });

  it("keeps one entry when the same thread is closed twice, moved to the front", () => {
    const store = useClosedViewStore.getState();
    store.remember({ kind: "thread", threadRef, title: "old title" });
    store.remember({ kind: "thread", threadRef: other, title: "other" });
    store.remember({ kind: "thread", threadRef, title: "new title" });
    expect(
      useClosedViewStore.getState().entries.map((e) => (e.kind === "thread" ? e.title : "")),
    ).toEqual(["new title", "other"]);
  });

  it("forgets a thread that was unarchived another way, and only that thread", () => {
    const store = useClosedViewStore.getState();
    store.remember({ kind: "thread", threadRef, title: "a" });
    store.remember({ kind: "thread", threadRef: other, title: "b" });
    store.remember({ kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } });
    store.forgetThread(threadRef);
    expect(useClosedViewStore.getState().entries.map((e) => e.kind)).toEqual([
      "panel-tab",
      "thread",
    ]);
  });

  it("restores a thread entry without needing it in the live shell", () => {
    const entries: ClosedViewEntry[] = [
      { id: "t", kind: "thread", threadRef, title: "a" },
      { id: "p", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } },
    ];
    expect(planNextReopen(entries, () => known).restore?.id).toBe("t");
  });

  it("drops a thread whose environment was removed and moves on", () => {
    const entries: ClosedViewEntry[] = [
      { id: "t", kind: "thread", threadRef, title: "a" },
      { id: "t2", kind: "thread", threadRef: other, title: "b" },
    ];
    const plan = planNextReopen(entries, (e) => ({
      ...known,
      environmentKnown: e.id === "t2",
    }));
    expect(plan.drop.map((e) => e.id)).toEqual(["t"]);
    expect(plan.restore?.id).toBe("t2");
  });

  it("keeps v2 entries when the stored data moves to v3 and drops unreadable ones", () => {
    const v2Tab = { id: "p", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } };
    const v3Thread = { id: "t", kind: "thread", threadRef, title: "a" };
    expect(
      migrateClosedViewState({ entries: [v2Tab, v3Thread, { id: "x", kind: "thread" }, null] })
        .entries,
    ).toEqual([v2Tab, v3Thread]);
    expect(migrateClosedViewState(null).entries).toEqual([]);
  });

  describe("reopenClosedThread", () => {
    const deps = (overrides: Partial<ReopenThreadDeps> = {}) => ({
      isEnvironmentLive: vi.fn(() => true),
      readShell: vi.fn(() => null),
      unarchive: vi.fn(async (): Promise<"reopened" | "gone" | "unavailable"> => "reopened"),
      navigate: vi.fn(async () => {}),
      ...overrides,
    });

    it("unarchives an archived thread, then navigates to it", async () => {
      const d = deps();
      expect(await reopenClosedThread(d)).toBe("reopened");
      expect(d.unarchive).toHaveBeenCalledOnce();
      expect(d.navigate).toHaveBeenCalledOnce();
    });

    it("only navigates when the thread is already active", async () => {
      const d = deps({ readShell: () => ({ archivedAt: null, deletedAt: null }) });
      expect(await reopenClosedThread(d)).toBe("reopened");
      expect(d.unarchive).not.toHaveBeenCalled();
      expect(d.navigate).toHaveBeenCalledOnce();
    });

    it("reports offline without calling the server or navigating", async () => {
      const d = deps({ isEnvironmentLive: () => false });
      expect(await reopenClosedThread(d)).toBe("offline");
      expect(d.unarchive).not.toHaveBeenCalled();
      expect(d.navigate).not.toHaveBeenCalled();
    });

    it("reports a deleted thread as gone without creating anything", async () => {
      const d = deps({ readShell: () => ({ archivedAt: "t", deletedAt: "t" }) });
      expect(await reopenClosedThread(d)).toBe("gone");
      expect(d.unarchive).not.toHaveBeenCalled();
      expect(d.navigate).not.toHaveBeenCalled();
    });

    it("reports gone only when the server confirms the thread is missing", async () => {
      const d = deps({ unarchive: async () => "gone" });
      expect(await reopenClosedThread(d)).toBe("gone");
      expect(d.navigate).not.toHaveBeenCalled();
    });

    it("keeps the entry retryable when the server could not answer", async () => {
      const d = deps({ unarchive: async () => "unavailable" });
      expect(await reopenClosedThread(d)).toBe("unavailable");
      expect(d.navigate).not.toHaveBeenCalled();
    });

    it("does not unarchive blind while the thread list has not loaded", async () => {
      const d = deps({ isEnvironmentLive: () => false, readShell: () => null });
      expect(await reopenClosedThread(d)).toBe("offline");
      expect(d.unarchive).not.toHaveBeenCalled();
    });
  });
});
