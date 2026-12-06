import { threadKey } from "@t3tools/client-runtime/state/entities";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking as isSidebarThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import * as DateTime from "effect/DateTime";
import { deriveActiveWorkStartedAt } from "../session-logic.ts";
import { describe, expect, it } from "vite-plus/test";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import {
  shouldCreateNewThreadInCurrentProject,
  deleteSelectedThreadEntries,
  applyThreadBatch,
  getFallbackThreadIdAfterDelete,
  attentionDismissVisitedAt,
  hasUnseenCompletion,
  resolveSidebarActivePath,
  resolveSidebarNestedLayoutKey,
  resolveSidebarRouteNestExpansion,
  resolveSidebarRowThreadId,
  orderItemsByPreferredIds,
  pinOrderKeyBetween,
  resolveSidebarSweepKeys,
  resolveSidebarThreadStatus,
  resolveThreadStatusPill,
  resolveWindowTitleThreadStatus,
  resolveWorkingStartedAt,
  searchSidebarThreads,
  shouldRecedeSidebarThread,
  sortInboxThreadsByReturn,
  resolveSidebarDropTarget,
  planSidebarThreadDrop,
  resolveSidebarReorderableThreadKeys,
  resolveSidebarThreadSection,
  sortPinnedThreadsForSidebar,
  sortScopedProjectsForSidebar,
  sortSidebarV2ProjectGroups,
  shouldNavigateAfterThreadSnooze,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  buildMultiSelectThreadMenuItems,
  buildSidebarListItems,
  countArchivedThreadsInScope,
  filterSidebarV2VisibleThreads,
  isThreadAttentionDismissible,
  resolveSidebarDropVerb,
  resolveSidebarOfflineBanner,
  resolveBannerOfflineEnvironmentIds,
  resolveSidebarRowPresentation,
  resolveSidebarThreadState,
  resolveThreadAttention,
  shouldShowSidebarEmptyState,
  sidebarMarkerId,
  sidebarProjectScopeLabel,
  threadAttentionDetail,
  groupDisconnectedThreads,
  splitSidebarThreadsByConnection,
  splitSidebarThreadsByEnvironmentFilter,
  resolveSidebarEnvironmentFilter,
} from "./Sidebar.logic";
import { RELAY_FAILURE_TEXT } from "./chat/relayFailureText";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  BotHeldActionId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type Project,
  type Thread,
} from "../types";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import {
  completeSidebarRouteReveal,
  pendingSidebarRouteReveal,
  resolveSidebarRouteReveal,
} from "./sidebar/routeReveal";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);
  const failure = AsyncResult.failure(Cause.fail(new Error("Delete failed")));
  const interrupted = AsyncResult.failure(Cause.interrupt());

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });

  it("continues after ordinary failures and keeps the first failure", async () => {
    const laterFailure = AsyncResult.failure(Cause.fail(new Error("Later failure")));
    const deletedKeysAtLastEntry: string[][] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries: [...entries, { threadKey: "four" }],
      delete: async ({ threadKey }, deletedThreadKeys) => {
        if (threadKey === "one") return failure;
        if (threadKey === "three") return laterFailure;
        if (threadKey === "four") deletedKeysAtLastEntry.push([...deletedThreadKeys]);
        return success;
      },
    });

    expect(deletedKeysAtLastEntry).toEqual([["two"]]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["two", "four"]),
      firstFailure: failure,
    });
  });

  it.each([
    { firstResult: success, deletedThreadKeys: new Set(["one"]), firstFailure: null },
    { firstResult: failure, deletedThreadKeys: new Set<string>(), firstFailure: failure },
  ])("stops on interruption and preserves earlier results %#", async (testCase) => {
    const attemptedThreadKeys: string[] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }) => {
        attemptedThreadKeys.push(threadKey);
        return threadKey === "one" ? testCase.firstResult : interrupted;
      },
    });

    expect(attemptedThreadKeys).toEqual(["one", "two"]);
    expect(outcome).toEqual({
      deletedThreadKeys: testCase.deletedThreadKeys,
      firstFailure: testCase.firstFailure,
    });
  });
});

describe("applyThreadBatch", () => {
  it("reports a running thread and drops only applied rows from the selection", async () => {
    const environmentId = EnvironmentId.make("environment-batch");
    const running = ThreadId.make("running");
    const idle = ThreadId.make("idle");
    const outcome = await applyThreadBatch({
      threads: [
        { environmentId, id: running, title: "Running", key: "running-key" },
        { environmentId, id: idle, title: "Idle", key: "idle-key" },
      ],
      dispatch: async () =>
        AsyncResult.success({
          batch: {
            items: [
              { threadId: running, status: "running" },
              { threadId: idle, status: "applied" },
            ],
          },
        }),
    });
    expect([...outcome.prunedKeys]).toEqual(["idle-key"]);
    expect(outcome.failures).toEqual(["Running 正在跑，未删除"]);
  });
});

describe("sidebar thread lineage helpers", () => {
  it("maps an open subagent to its nearest visible ancestor's sidebar row", () => {
    const environmentId = EnvironmentId.make("environment-row");
    const otherEnvironmentId = EnvironmentId.make("environment-other");
    const subagentOf = (id: string, parentId: ThreadId, environment = environmentId) =>
      makeThreadFixture({
        id: ThreadId.make(id),
        environmentId: environment,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
      });
    const root = makeThreadFixture({ id: ThreadId.make("thread-root"), environmentId });
    const fork = makeThreadFixture({
      id: ThreadId.make("thread-fork"),
      environmentId,
      lineage: {
        rootThreadId: root.id,
        parentThreadId: root.id,
        relationshipToParent: "fork",
      },
    });
    const child = subagentOf("thread-child", root.id);
    const grandchild = subagentOf("thread-grandchild", child.id);
    const forkChild = subagentOf("thread-fork-child", fork.id);
    const orphan = subagentOf("thread-orphan", ThreadId.make("thread-missing"));
    const elsewhere = subagentOf("thread-elsewhere", root.id, otherEnvironmentId);
    const threads = [root, fork, child, grandchild, forkChild, orphan, elsewhere];

    const none = new Set<string>();
    expect(resolveSidebarRowThreadId(child.id, environmentId, threads, none)).toBe(root.id);
    expect(resolveSidebarRowThreadId(grandchild.id, environmentId, threads, none)).toBe(root.id);
    expect(resolveSidebarRowThreadId(forkChild.id, environmentId, threads, none)).toBe(fork.id);
    expect(resolveSidebarRowThreadId(elsewhere.id, otherEnvironmentId, threads, none)).toBe(
      elsewhere.id,
    );
    expect(resolveSidebarRowThreadId(orphan.id, environmentId, threads, none)).toBe(orphan.id);
    const loopA = subagentOf("thread-loop-a", ThreadId.make("thread-loop-b"));
    const loopB = subagentOf("thread-loop-b", loopA.id);
    expect(resolveSidebarRowThreadId(loopA.id, environmentId, [loopA, loopB], none)).toBe(loopA.id);

    const key = (thread: { id: ThreadId }) =>
      scopedThreadKey(scopeThreadRef(environmentId, thread.id));
    expect(resolveSidebarActivePath(root.id, environmentId, threads, none)).toEqual([]);
    expect(resolveSidebarActivePath(grandchild.id, environmentId, threads, none)).toEqual([
      key(child),
      key(grandchild),
    ]);
    expect(resolveSidebarActivePath(forkChild.id, environmentId, threads, none)).toEqual([
      key(forkChild),
    ]);
    expect(resolveSidebarActivePath(orphan.id, environmentId, threads, none)).toEqual([]);
    expect(resolveSidebarActivePath(loopA.id, environmentId, [loopA, loopB], none)).toEqual([]);

    // A session an agent created is passed too, while the lists show it under its creator.
    const createdBy = (id: string, creatorId: ThreadId) => {
      const thread = makeThreadFixture({ id: ThreadId.make(id), environmentId });
      return { ...thread, source: { ...thread.source, creatorThreadId: creatorId } };
    };
    const session = createdBy("thread-session", root.id);
    const sessionChild = subagentOf("thread-session-child", session.id);
    const withSession = [...threads, session, sessionChild];
    const under = new Set([threadKey({ environmentId, threadId: session.id })]);
    expect(resolveSidebarRowThreadId(sessionChild.id, environmentId, withSession, under)).toBe(
      root.id,
    );
    expect(resolveSidebarActivePath(sessionChild.id, environmentId, withSession, under)).toEqual([
      key(session),
      key(sessionChild),
    ]);
    expect(resolveSidebarRowThreadId(session.id, environmentId, withSession, none)).toBe(
      session.id,
    );
    expect(resolveSidebarActivePath(session.id, environmentId, withSession, none)).toEqual([]);
  });

  it("expands and measures only the rows that nest sessions of their own", () => {
    const environmentId = EnvironmentId.make("environment-nest");
    const key = (thread: { id: ThreadId }) =>
      scopedThreadKey(scopeThreadRef(environmentId, thread.id));
    const under = (
      id: string,
      parentId: ThreadId,
      overrides: { provider?: boolean; archivedAt?: string } = {},
    ) => {
      const thread = makeThreadFixture({
        id: ThreadId.make(id),
        environmentId,
        archivedAt: overrides.archivedAt ?? null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
      });
      return overrides.provider === true
        ? { ...thread, source: { ...thread.source, creationSource: "provider" as const } }
        : thread;
    };
    const root = makeThreadFixture({ id: ThreadId.make("thread-root"), environmentId });
    const task = under("thread-task", root.id);
    const taskOfTask = under("thread-task-of-task", task.id);
    const providerSubagent = under("thread-provider", root.id, { provider: true });
    const taskOfProvider = under("thread-task-of-provider", providerSubagent.id);
    const archivedTask = under("thread-archived", root.id, {
      archivedAt: "2026-03-09T10:00:00.000Z",
    });
    const threads = [root, task, taskOfTask, providerSubagent, taskOfProvider, archivedTask];

    expect(
      resolveSidebarRouteNestExpansion(key(root), [key(task), key(taskOfTask)], threads),
    ).toEqual([key(root), key(task)]);
    // A provider's own subagent has no row, so its parent stands in and nothing expands.
    expect(
      resolveSidebarRouteNestExpansion(
        key(root),
        [key(providerSubagent), key(taskOfProvider)],
        threads,
      ),
    ).toEqual([]);
    expect(resolveSidebarRouteNestExpansion(key(root), [], threads)).toEqual([]);

    const none = new Set<string>();
    expect(resolveSidebarNestedLayoutKey(threads, {}, none)).toBe("");
    expect(resolveSidebarNestedLayoutKey(threads, { [key(root)]: true }, none)).toBe(
      `${key(root)}:1`,
    );
    expect(
      resolveSidebarNestedLayoutKey(
        [...threads, under("thread-task-2", root.id)],
        { [key(root)]: true, [key(task)]: true },
        none,
      ),
    ).toBe([`${key(root)}:2`, `${key(task)}:1`].toSorted().join("|"));

    // A session an agent created has a row under its creator only while the lists nest it there.
    const created = makeThreadFixture({ id: ThreadId.make("thread-session"), environmentId });
    const session = { ...created, source: { ...created.source, creatorThreadId: task.id } };
    const withSession = [...threads, session];
    expect(
      resolveSidebarRouteNestExpansion(key(root), [key(task), key(session)], withSession),
    ).toEqual([key(root), key(task)]);
    const expanded = { [key(root)]: true, [key(task)]: true };
    expect(
      resolveSidebarNestedLayoutKey(
        withSession,
        expanded,
        new Set([threadKey({ environmentId, threadId: session.id })]),
      ),
    ).toBe([`${key(root)}:1`, `${key(task)}:2`].toSorted().join("|"));
    expect(resolveSidebarNestedLayoutKey(withSession, expanded, none)).toBe(
      [`${key(root)}:1`, `${key(task)}:1`].toSorted().join("|"),
    );
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("orderItemsByPreferredIds", () => {
  it("resolves legacy preference aliases without materializing project state", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: "physical-a", cwd: "/work/a" },
        { id: "physical-b", cwd: "/work/b" },
        { id: "physical-c", cwd: "/work/c" },
      ],
      preferredIds: ["legacy:/work/c", "legacy:/work/a"],
      getId: (project) => project.id,
      getPreferenceIds: (project) => [project.id, `legacy:${project.cwd}`],
    });

    expect(ordered.map((project) => project.id)).toEqual([
      "physical-c",
      "physical-a",
      "physical-b",
    ]);
  });
});

describe("resolveSidebarThreadStatus", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };

  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("shows queued sessions as queued", () => {
    expect(resolveSidebarThreadStatus({ ...idle, runtime: { ...runtime, status: "queued" } })).toBe(
      "queued",
    );
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "starting", awaitingSlot: true },
      }),
    ).toBe("queued");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "starting", awaitingSlot: false },
      }),
    ).toBe("working");
  });

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        hasPendingUserInput: true,
        runtime,
        blockedOnThreadWait: true,
      }),
    ).toBe("input");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        blockedOnThreadWait: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("keeps usage-limit stops Limited and visible until the thread recovers", () => {
    const limited = {
      ...runtime,
      status: "failed" as const,
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit" as const,
    };
    expect(resolveSidebarThreadStatus({ ...idle, runtime: limited })).toBe("limited");
    expect(
      resolveSidebarThreadStatus({ ...idle, runtime: { ...limited, status: "running" } }),
    ).toBe("working");
    expect(
      resolveSidebarThreadStatus({ ...idle, runtime: { ...limited, status: "completed" } }),
    ).toBe("ready");
    expect(
      shouldRecedeSidebarThread({
        status: "limited",
        isUnread: false,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(false);
  });

  it("reports worktree setup as preparing, and failed only while the latest run failed", () => {
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "preparing" as const },
      }),
    ).toBe("preparing");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
  });

  it("titles the window with live work and requests only", () => {
    const cases = [
      [{ ...idle, hasPendingApprovals: true, runtime }, "等你批准"],
      [{ ...idle, hasPendingUserInput: true }, "等你回答"],
      [{ ...idle, runtime: { ...runtime, status: "preparing" as const } }, "运行中"],
      [{ ...idle, runtime }, "运行中"],
      [{ ...idle, runtime, blockedOnThreadWait: true }, "运行中"],
      [{ ...idle, runtime: { ...runtime, status: "idle" as const } }, null],
      [{ ...idle, runtime: { ...runtime, status: "failed" as const } }, null],
      [{ ...idle, runtime: { ...runtime, status: "completed" as const } }, null],
      [idle, null],
    ] as const;
    for (const [thread, title] of cases) {
      expect(resolveWindowTitleThreadStatus(thread)).toBe(title);
    }
  });
});

describe("searchSidebarThreads", () => {
  const searchThread = (id: string, title: string, latestUserMessageAt: string) => ({
    environmentId: localEnvironmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: latestUserMessageAt,
    latestUserMessageAt,
    opens: null,
  });
  const threads = [
    searchThread("thread-1", "Fix workspace search", "2026-10-20T00:00:00.000Z"),
    searchThread("thread-2", "Review providers", "2026-10-22T00:00:00.000Z"),
    searchThread("thread-3", "WORKTREE cleanup", "2026-09-01T00:00:00.000Z"),
    searchThread("thread-4", "Homework notes", "2026-10-22T00:00:00.000Z"),
  ];
  const now = Date.parse("2026-10-23T00:00:00.000Z");
  const contentKeys = (...ids: ReadonlyArray<string>) =>
    new Set(
      ids.map((id) =>
        threadSearchMatchKey({ environmentId: localEnvironmentId, threadId: ThreadId.make(id) }),
      ),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchSidebarThreads(threads, "work", contentKeys("thread-1", "thread-2"), now)).toEqual(
      {
        titleMatches: [threads[0], threads[2], threads[3]],
        contentMatches: [threads[1]],
      },
    );
  });
});

describe("resolveWorkingStartedAt", () => {
  const runtime = {
    status: "running" as const,
    providerName: "Codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activeRunId: RunId.make("turn-1"),
    lastError: null,
    updatedAt: "2026-03-09T10:02:00.000Z",
  };

  it("does not invent a start from activity updates when the newest run completed", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun(),
        runtime,
      }),
    ).toBeNull();
  });

  it.each(["queued", "cancelled"] as const)(
    "shares the detail timer when a newer run is %s",
    (status) => {
      const activityStartedAt = "2026-03-09T10:00:00.000Z";
      const latestRun = {
        ...makeLatestRun(),
        runId: RunId.make("newer-run"),
        status,
        startedAt: null,
        completedAt: status === "queued" ? null : "2026-03-09T10:05:00.000Z",
      };
      for (const updatedAt of ["2026-03-09T10:30:00.000Z", "2026-03-09T10:50:00.000Z"]) {
        const activeRuntime = { ...runtime, updatedAt, activityStartedAt };
        expect(resolveWorkingStartedAt({ latestRun, runtime: activeRuntime })).toBe(
          activityStartedAt,
        );
        expect(deriveActiveWorkStartedAt(latestRun, activeRuntime, updatedAt)).toBe(
          activityStartedAt,
        );
      }
      expect(
        deriveActiveWorkStartedAt(
          latestRun,
          { ...runtime, activityStartedAt: null },
          "2026-03-09T10:50:00.000Z",
        ),
      ).toBeNull();
    },
  );
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it("shows an active thread wait without a pulse and resumes Working when it ends", () => {
    const blocked = { ...baseThread, blockedOnThreadWait: true };
    expect(resolveSidebarThreadStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({
      label: "等待中",
      pulse: false,
    });

    const resumed = { ...blocked, blockedOnThreadWait: false };
    expect(resolveSidebarThreadStatus(resumed)).toBe("working");
    expect(resolveThreadStatusPill({ thread: resumed })).toMatchObject({
      label: "运行中",
      pulse: true,
    });
  });

  it("shows waiting for an idle thread with pending background tasks", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          pendingBackgroundTasks: [
            { taskId: "bg-1", description: "Watch build", kind: "monitor", awaited: true },
          ],
          runtime: {
            ...baseThread.runtime,
            status: "idle",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({
      label: "等待中",
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    });
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "计划已就绪", pulse: false });
  });

  it("does not manufacture completed state without a client visit marker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toBeNull();
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "有新结果", pulse: false });
  });

  it("shows failed, not completed, when the unseen run failed", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "failed",
            activeRunId: null,
            lastError: "Provider turn failed.",
          },
        },
      }),
    ).toMatchObject({ label: "出错了", pulse: false });
  });

  it("shows failed, not plan ready, when a plan run proposed a plan and then failed", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: { ...baseThread.runtime, status: "failed", activeRunId: null },
        },
      }),
    ).toMatchObject({ label: "出错了" });
  });

  it("drops the failed pill once the failure has been seen", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:06:00.000Z",
          runtime: { ...baseThread.runtime, status: "failed", activeRunId: null },
        },
      }),
    ).toBeNull();
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  const { defaultModelSelection, ...rest } = overrides;
  return {
    id: ProjectId.make("project-1"),
    environmentId: localEnvironmentId,
    title: "项目",
    workspaceRoot: "/tmp/project",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...defaultModelSelection,
    },
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    scripts: [],
    ...rest,
  };
}

function makeThread(overrides: ThreadFixtureOverrides = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "会话",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    turnCount: 1,
    ...overrides,
  });
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });

  it.each([
    [
      "snoozed",
      { snoozedUntil: "2099-01-01T00:00:00.000Z", snoozedAt: "2026-03-09T10:06:00.000Z" },
    ],
    ["settled", { settledOverride: "settled", settledAt: "2026-03-09T10:06:00.000Z" }],
    [
      "side chat",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
    [
      "subagent",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "subagent",
        },
      },
    ],
  ] as const)("skips a %s thread the sidebar does not list", (_state, parked) => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-visible"),
          createdAt: "2026-03-09T10:01:00.000Z",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-parked"),
          createdAt: "2026-03-09T10:02:00.000Z",
          updatedAt: "2026-03-09T10:06:00.000Z",
          ...parked,
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          createdAt: "2026-03-09T10:03:00.000Z",
          updatedAt: "2026-03-09T10:03:00.000Z",
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-visible"));
  });
});

describe("sortScopedProjectsForSidebar", () => {
  it("keeps identical project ids in different environments separate", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const sharedProjectId = ProjectId.make("shared-project");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: sharedProjectId,
        title: "Local project",
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: sharedProjectId,
        title: "Remote project",
      }),
    ];
    const threads = [
      makeThread({
        environmentId: localEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        environmentId: remoteEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:10:00.000Z",
      }),
    ];

    const sorted = sortScopedProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.title)).toEqual(["Remote project", "Local project"]);
  });

  it("does not use archived threads as project activity", () => {
    const projects = [
      makeProject({
        id: ProjectId.make("project-visible"),
        title: "Visible project",
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeProject({
        id: ProjectId.make("project-archived"),
        title: "Archived-only project",
        updatedAt: "2026-03-09T10:00:00.000Z",
      }),
    ];
    const threads = [
      makeThread({
        id: ThreadId.make("thread-visible"),
        projectId: ProjectId.make("project-visible"),
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-archived"),
        projectId: ProjectId.make("project-archived"),
        updatedAt: "2026-03-09T10:10:00.000Z",
        archivedAt: "2026-03-09T10:11:00.000Z",
      }),
    ];

    const sorted = sortScopedProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.title)).toEqual([
      "Visible project",
      "Archived-only project",
    ]);
  });
});

describe("sortSidebarV2ProjectGroups", () => {
  it("does not let a hidden subagent thread reorder projects", () => {
    const olderProjectId = ProjectId.make("project-older");
    const newerProjectId = ProjectId.make("project-newer");
    const olderRootThreadId = ThreadId.make("thread-older-root");
    const projects = [
      {
        ...makeProject({ id: olderProjectId, title: "A older project" }),
        projectKey: "logical-older",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: olderProjectId }],
      },
      {
        ...makeProject({ id: newerProjectId, title: "Z newer project" }),
        projectKey: "logical-newer",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: newerProjectId }],
      },
    ];
    const threads = [
      makeThread({
        id: olderRootThreadId,
        projectId: olderProjectId,
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-newer-root"),
        projectId: newerProjectId,
        updatedAt: "2026-03-09T10:05:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-hidden-subagent"),
        projectId: olderProjectId,
        updatedAt: "2026-03-09T10:10:00.000Z",
        lineage: {
          rootThreadId: olderRootThreadId,
          parentThreadId: olderRootThreadId,
          relationshipToParent: "subagent",
        },
      }),
    ];

    expect(
      sortSidebarV2ProjectGroups(projects, threads, "updated_at", new Set()).map(
        (project) => project.projectKey,
      ),
    ).toEqual(["logical-newer", "logical-older"]);
  });
});

describe("pinOrderKeyBetween", () => {
  it("stays strictly ordered under repeated top insertion", () => {
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });

  it("returns null for corrupt or out-of-order bounds instead of throwing", () => {
    expect(pinOrderKeyBetween("z", "a")).toBeNull();
    expect(pinOrderKeyBetween("A!", null)).toBeNull();
    expect(pinOrderKeyBetween(null, "ma")).toBeNull();
    expect(pinOrderKeyBetween("m", "m")).toBeNull();
  });
});

describe("sortPinnedThreadsForSidebar", () => {
  const pinnable = (input: { id: string; createdAt: string; pinOrderKey?: string | null }) => ({
    id: input.id,
    createdAt: input.createdAt,
    pinOrderKey: input.pinOrderKey ?? null,
  });

  it("sorts keyed threads by key ahead of keyless threads in creation order", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "keyless-old", createdAt: "2026-03-09T08:00:00.000Z" }),
      pinnable({ id: "second", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" }),
      pinnable({ id: "keyless-new", createdAt: "2026-03-09T12:00:00.000Z" }),
      pinnable({ id: "first", createdAt: "2026-03-09T07:00:00.000Z", pinOrderKey: "g" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "first",
      "second",
      "keyless-new",
      "keyless-old",
    ]);
  });

  it("breaks equal keys by id so raced writes render identically everywhere", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "b", createdAt: "2026-03-09T10:00:00.000Z", pinOrderKey: "m" }),
      pinnable({ id: "a", createdAt: "2026-03-09T11:00:00.000Z", pinOrderKey: "m" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["a", "b"]);
  });
});

describe("resolveSidebarSweepKeys", () => {
  const ordered = ["a", "b", "c", "d", "blocked"];
  const canSettle = (key: string) => key !== "blocked";

  it("leaves out rows that cannot settle and rows that left the list", () => {
    expect(resolveSidebarSweepKeys(ordered, "c", "blocked", canSettle)).toEqual(["c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "gone", "a", canSettle)).toEqual([]);
  });
});

describe("navigation after snoozing a thread", () => {
  it.each([
    ["2099-01-01T00:00:00.000Z", "thread", true],
    [null, "thread", false],
    ["2026-09-12T09:00:00.000Z", "thread", false],
    ["2099-01-01T00:00:00.000Z", "thread", false, true],
    ["2099-01-01T00:00:00.000Z", "other-thread", false],
  ] as const)(
    "snooze until %s on %s navigates: %s",
    (snoozedUntil, currentThreadKey, expected, hasPendingApprovals: boolean = false) => {
      expect(
        shouldNavigateAfterThreadSnooze({
          threadKey: "thread",
          currentThreadKey,
          now: "2026-09-12T10:00:00.000Z",
          thread: {
            snoozedUntil,
            snoozedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals,
            hasPendingUserInput: false,
          },
        }),
      ).toBe(expected);
    },
  );
});

describe("unseen completion with background work", () => {
  it.each([
    {
      roster: "dev server",
      task: { kind: "command" },
      status: "ready",
      receded: false,
      pill: "有新结果",
    },
    {
      roster: "dev server watchdog",
      task: { kind: "monitor" },
      status: "ready",
      receded: false,
      pill: "有新结果",
    },
    {
      roster: "awaited command",
      task: { kind: "command", awaited: true },
      status: "waiting",
      receded: true,
      pill: "等待中",
    },
  ] as const)("presents a completed thread with a $roster roster", (expected) => {
    const thread = presentThreadShell(localEnvironmentId, {
      ...makeThreadFixture().source,
      latestRunId: RunId.make("run-background-completion"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T00:59:00.000Z"),
      pendingBackgroundTasks: [{ taskId: "background-work", ...expected.task }],
    });
    const status = resolveSidebarThreadStatus(thread);
    const isUnread = hasUnseenCompletion(thread);

    expect(isUnread).toBe(true);
    expect(status).toBe(expected.status);
    expect(
      shouldRecedeSidebarThread({
        status,
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(expected.receded);
    expect(isSidebarThreadWorking(thread)).toBe(expected.receded);
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: expected.pill });
  });
});

describe("Working shelf (beta)", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const backgroundTask = {
    taskId: "bg-1",
    description: "Watch build",
    kind: "monitor" as const,
    awaited: true as const,
  };
  const idle = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: makeLatestRun(),
    runtime: null,
  };
  const waiting = {
    ...idle,
    runtime: { ...runtime, status: "idle" as const },
    pendingBackgroundTasks: [backgroundTask],
  };

  it("folds away running threads and threads waiting on background work only", () => {
    expect(isSidebarThreadWorking({ ...idle, runtime })).toBe(true);
    expect(isSidebarThreadWorking(waiting)).toBe(true);
    expect(isSidebarThreadWorking(idle)).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingApprovals: true })).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingUserInput: true })).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...waiting,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe(false);
  });

  it("keeps a ready plan in the inbox while background work runs", () => {
    expect(
      isSidebarThreadWorking({
        ...waiting,
        interactionMode: "plan",
        hasActionableProposedPlan: true,
      }),
    ).toBe(false);
  });

  describe("sortInboxThreadsByReturn", () => {
    const thread = (
      id: string,
      input: { createdAt: string; completedAt?: string | null; unsettledAt?: string },
    ) => ({
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      createdAt: input.createdAt,
      unsettledAt: input.unsettledAt ?? null,
      latestRun:
        input.completedAt === undefined
          ? null
          : { ...makeLatestRun({ completedAt: input.completedAt }), requestedAt: input.createdAt },
    });

    it("puts the thread that finished last on top, whatever its age", () => {
      const sorted = sortInboxThreadsByReturn([
        thread("new", { createdAt: "2026-03-09T11:00:00.000Z" }),
        thread("old-finished-now", {
          createdAt: "2026-03-01T09:00:00.000Z",
          completedAt: "2026-03-09T12:00:00.000Z",
        }),
        thread("reopened", {
          createdAt: "2026-03-02T09:00:00.000Z",
          unsettledAt: "2026-03-09T11:30:00.000Z",
        }),
      ]);
      expect(sorted.map((entry) => entry.id)).toEqual(["old-finished-now", "reopened", "new"]);
    });

    it("counts a return the server does not stamp, like an approval request", () => {
      const waiting = thread("asks-approval", {
        createdAt: "2026-03-09T09:00:00.000Z",
        completedAt: null,
      });
      const finished = thread("finished", {
        createdAt: "2026-03-09T09:30:00.000Z",
        completedAt: "2026-03-09T11:00:00.000Z",
      });
      expect(sortInboxThreadsByReturn([finished, waiting]).map((entry) => entry.id)).toEqual([
        "finished",
        "asks-approval",
      ]);
      expect(
        sortInboxThreadsByReturn([finished, waiting], (entry) =>
          entry === waiting ? Date.parse("2026-03-09T11:05:00.000Z") : undefined,
        ).map((entry) => entry.id),
      ).toEqual(["asks-approval", "finished"]);
    });
  });

  describe("dragging", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      row("a2", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
      expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
      expect(resolveSidebarDropTarget(items, "p1", "a2")).toEqual({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropVerb("active", "working")).toBeNull();
    });

    it("drops below the rows waiting on the user, which belong to neither order", () => {
      const waiting: readonly SidebarListItem[] = [
        marker("attention-header"),
        row("n1", "attention"),
        marker("attention-more"),
        ...items,
      ];
      const pinnedFirst = { section: "pinned", pinnedOrder: ["a2", "p1"], activeOrder: ["a1"] };
      expect(resolveSidebarDropTarget(waiting, "a2", "p1")).toEqual(pinnedFirst);
      expect(resolveSidebarDropTarget(waiting, "a2", sidebarMarkerId("pinned-header"))).toEqual(
        pinnedFirst,
      );
      expect(resolveSidebarDropTarget(waiting, "p1", "a2")).toEqual({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropTarget(waiting, "n1", sidebarMarkerId("pinned-header"))).toEqual({
        section: "pinned",
        pinnedOrder: ["n1", "p1"],
        activeOrder: ["a1", "a2"],
      });
      expect(resolveSidebarDropTarget(waiting, "a1", "n1")).toBeNull();
    });

    it.each([
      ["pinned", "p1"],
      ["active", "a2"],
      ["settled", "s1"],
    ] as const)(
      "does not move a Working thread into %s when its reference drag ends in the sidebar",
      (section, overKey) => {
        const target = resolveSidebarDropTarget(items, "w1", overKey);
        expect(target?.section).toBe(section);
        expect(
          planSidebarThreadDrop({
            activeKey: "w1",
            activeSection: "working",
            target: target!,
            pinnedOrder: ["p1"],
            pinnedKeysById: new Map([["p1", "m"]]),
            activeOrder: ["a1", "a2"],
            activeKeysById: new Map([
              ["a1", "f"],
              ["a2", "t"],
            ]),
            activeTimeOrdered: true,
          }),
        ).toEqual({ kind: "none" });
      },
    );

    it("arranges the rows it can write when another row's server cannot store an order", () => {
      const plan = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: {
          section: "active",
          pinnedOrder: [],
          activeOrder: ["offline", "a2", "a1"],
        },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a1", "a2"],
        activeKeysById: new Map([
          ["offline", null],
          ["a1", null],
          ["a2", null],
        ]),
        activeReorderableKeys: new Set(["a1", "a2"]),
      });
      expect(plan.kind).toBe("move-active");
      if (plan.kind !== "move-active") return;
      expect(plan.assignments.map(({ id }) => id)).toEqual(["a2", "a1"]);
      const [a2, a1] = plan.assignments.map(({ orderKey }) => orderKey);
      expect(a2! < a1!).toBe(true);

      const above = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: { section: "active", pinnedOrder: [], activeOrder: ["a2", "offline"] },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a2"],
        activeKeysById: new Map([
          ["offline", "m"],
          ["a2", "t"],
        ]),
        activeReorderableKeys: new Set(["a2"]),
      });
      expect(above.kind === "move-active" && above.assignments[0]!.orderKey < "m").toBe(true);
    });

    describe("reordering with cached offline configuration", () => {
      const onlineEnvironmentId = EnvironmentId.make("online");
      const offlineEnvironmentId = EnvironmentId.make("offline");
      const capabilities = {
        repositoryIdentity: true,
        threadPinning: true,
        threadPinReorder: true,
        threadActiveReorder: true,
      };
      const config = (environmentId: EnvironmentId) => ({
        environment: {
          environmentId,
          label: environmentId,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.1.1",
          capabilities,
        },
      });
      const serverConfigs = new Map([
        [onlineEnvironmentId, config(onlineEnvironmentId)],
        [offlineEnvironmentId, config(offlineEnvironmentId)],
      ]);
      const thread = (
        id: string,
        environmentId = onlineEnvironmentId,
        key: string | null = null,
      ) => ({
        id: ThreadId.make(id),
        environmentId,
        createdAt: `2026-03-09T${id === "offline" ? "12" : id === "online" ? "11" : "10"}:00:00.000Z`,
        activeOrderKey: key,
        pinOrderKey: key,
      });
      const keyOf = (entry: ReturnType<typeof thread>) =>
        scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id));
      const online = thread("online");
      const offline = thread("offline", offlineEnvironmentId);
      const membership = (connectedEnvironmentIds = [onlineEnvironmentId]) =>
        resolveSidebarReorderableThreadKeys({
          threads: [online, offline],
          serverConfigs,
          connectedEnvironmentIds,
        });
      const planDrop = (input: {
        section: "active" | "pinned";
        rows: ReturnType<typeof thread>[];
        moved: ReturnType<typeof thread>;
        order: ReturnType<typeof thread>[];
        from?: "active" | "pinned";
        connectedEnvironmentIds?: EnvironmentId[];
      }) => {
        const writable = resolveSidebarReorderableThreadKeys({
          threads: input.rows,
          serverConfigs,
          connectedEnvironmentIds: input.connectedEnvironmentIds ?? [onlineEnvironmentId],
        });
        const sort = (rows: typeof input.rows) =>
          input.section === "active"
            ? sortActiveThreadsByOrderKey(rows)
            : sortPinnedThreadsByOrderKey(rows);
        const originalOrder = sort(input.rows).map(keyOf);
        const targetOrder = input.order.map(keyOf);
        const keysById = new Map(input.rows.map((entry) => [keyOf(entry), entry.activeOrderKey]));
        const plan = planSidebarThreadDrop({
          activeKey: keyOf(input.moved),
          activeSection: input.from ?? input.section,
          target: { section: input.section, pinnedOrder: targetOrder, activeOrder: targetOrder },
          pinnedOrder: originalOrder,
          activeOrder: originalOrder,
          pinnedKeysById: keysById,
          activeKeysById: keysById,
          reorderableKeys: writable.draggableThreadKeys,
          activeReorderableKeys: writable.activeReorderableThreadKeys,
        });
        const assignments =
          plan.kind === "move-active" || plan.kind === "reorder-pinned"
            ? plan.assignments
            : plan.kind === "pin"
              ? [
                  ...plan.extraAssignments,
                  ...(plan.orderKey === undefined
                    ? []
                    : [{ id: keyOf(input.moved), orderKey: plan.orderKey }]),
                ]
              : [];
        const assignedKeys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
        const actualOrder = sort(
          input.rows.map((entry) => ({
            ...entry,
            activeOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.activeOrderKey,
            pinOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.pinOrderKey,
          })),
        ).map(keyOf);

        return { plan, assignments, actualOrder, targetOrder };
      };

      it("excludes cached capable offline rows from both writable sets", () => {
        const writable = membership();

        expect([...writable.draggableThreadKeys]).toEqual([keyOf(online)]);
        expect([...writable.activeReorderableThreadKeys]).toEqual([keyOf(online)]);
        expect(serverConfigs.has(offlineEnvironmentId)).toBe(true);
      });

      it("updates membership through disconnect, reconnect, and missing configuration", () => {
        expect(membership([]).draggableThreadKeys.size).toBe(0);
        const connected = membership([onlineEnvironmentId, offlineEnvironmentId]);
        expect(connected.draggableThreadKeys.size).toBe(2);
        expect(connected.activeReorderableThreadKeys.size).toBe(2);

        const changed = resolveSidebarReorderableThreadKeys({
          threads: [online, offline],
          connectedEnvironmentIds: [onlineEnvironmentId, offlineEnvironmentId],
          serverConfigs: new Map([[onlineEnvironmentId, config(onlineEnvironmentId)]]),
        });
        expect([...changed.draggableThreadKeys]).toEqual([keyOf(online)]);
        expect([...changed.activeReorderableThreadKeys]).toEqual([keyOf(online)]);
      });

      it.each(["active", "pinned"] as const)(
        "replans a disconnected drag source in %s",
        (section) => {
          const bound = thread("offline", offlineEnvironmentId, "m");
          const moved = thread("online", onlineEnvironmentId, "t");
          const input = { section, rows: [bound, moved], moved, order: [moved, bound] };
          expect(planDrop(input).plan.kind).toBe(
            section === "active" ? "move-active" : "reorder-pinned",
          );

          const disconnected = planDrop({ ...input, connectedEnvironmentIds: [] });

          expect(disconnected.plan).toEqual({ kind: "none" });
          expect(disconnected.assignments).toEqual([]);
        },
      );

      it.each(["active", "pinned"] as const)("preserves a keyed offline bound in %s", (section) => {
        const bound = thread("offline", offlineEnvironmentId, "m");
        const moved = thread("online", onlineEnvironmentId, "t");
        const result = planDrop({ section, rows: [bound, moved], moved, order: [moved, bound] });

        expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });

      it.each(["active", "pinned"] as const)(
        "rejects rebalancing a keyed offline bound in %s",
        (section) => {
          const bound = thread("offline", offlineEnvironmentId, "m");
          const neighbor = thread("neighbor");
          const result = planDrop({
            section,
            rows: [bound, online, neighbor],
            moved: online,
            order: [bound, neighbor, online],
          });

          expect(result.plan).toEqual({ kind: "none" });
          expect(result.assignments).toEqual([]);
        },
      );

      it.each(["active", "pinned"] as const)(
        "rejects crossing the frozen keyless boundary in %s",
        (section) => {
          const bound = {
            ...offline,
            createdAt:
              section === "active" ? "2026-03-09T12:00:00.000Z" : "2026-03-09T10:00:00.000Z",
          };
          const order = section === "active" ? [online, bound] : [bound, online];
          const result = planDrop({ section, rows: [bound, online], moved: online, order });

          expect(result.plan).toEqual({ kind: "none" });
          expect(result.assignments).toEqual([]);
        },
      );

      it.each(["active", "pinned"] as const)(
        "allows realizable moves beside a frozen keyless row in %s",
        (section) => {
          const neighbor = thread("neighbor");
          const order =
            section === "active" ? [offline, neighbor, online] : [online, neighbor, offline];
          const result = planDrop({
            section,
            rows: [offline, online, neighbor],
            moved: online,
            order,
          });

          expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
          expect(result.assignments.length).toBeGreaterThan(0);
          expect(result.assignments.every(({ id }) => id !== keyOf(offline))).toBe(true);
          expect(result.actualOrder).toEqual(result.targetOrder);
        },
      );

      it.each(["active", "pinned"] as const)(
        "checks fallback assignments to other rows at the %s boundary",
        (section) => {
          const neighbor = thread("neighbor");
          const order =
            section === "active" ? [neighbor, offline, online] : [online, offline, neighbor];
          const result = planDrop({
            section,
            rows: [offline, online, neighbor],
            moved: online,
            order,
          });

          expect(result.plan).toEqual({ kind: "none" });
        },
      );

      it.each(["active", "pinned"] as const)(
        "rejects impossible pin/unpin placement across the %s boundary",
        (section) => {
          const order = section === "active" ? [online, offline] : [offline, online];
          const result = planDrop({
            section,
            rows: [offline, online],
            moved: online,
            order,
            from: section === "active" ? "pinned" : "active",
          });

          expect(result.plan).toEqual({ kind: "none" });
        },
      );
    });

    it("only changes lifecycle when the inbox is time-ordered", () => {
      const base = {
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1", "a2"],
        activeKeysById: new Map([
          ["a1", "f"],
          ["a2", "t"],
        ]),
        activeTimeOrdered: true,
      };
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "a1",
          activeSection: "active",
          target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
        }),
      ).toEqual({ kind: "none" });
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "p1",
          activeSection: "pinned",
          target: { section: "active", pinnedOrder: [], activeOrder: ["a1", "p1", "a2"] },
        }),
      ).toEqual({
        kind: "move-active",
        order: null,
        assignments: [],
        unpin: true,
        unsettle: false,
        unsnooze: false,
      });
    });
  });
});

describe("pendingSidebarRouteReveal", () => {
  it("keeps a revealed thread settled across a mount that reads no route params", () => {
    const reveal = { observedKey: null, pendingKey: null };
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBe("env:a1");
    completeSidebarRouteReveal(reveal);

    // Back from Settings: location commits before the thread match does.
    expect(pendingSidebarRouteReveal(reveal, null)).toBeNull();
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBeNull();

    expect(pendingSidebarRouteReveal(reveal, "env:b1")).toBe("env:b1");
  });

  it("keeps a pending reveal through a render without route params", () => {
    const reveal = { observedKey: null, pendingKey: null };
    pendingSidebarRouteReveal(reveal, "env:a1");
    expect(pendingSidebarRouteReveal(reveal, null)).toBeNull();
    expect(pendingSidebarRouteReveal(reveal, "env:a1")).toBe("env:a1");
  });
});

describe("resolveSidebarRouteReveal", () => {
  const scopedProjectKeys = new Set(["environment-test:project-scoped"]);
  const hidden = makeThreadFixture({ projectId: ProjectId.make("project-other") });
  const hiddenKey = "environment-test:thread-test";
  const findThread = (key: string) => (key === hiddenKey ? hidden : undefined);

  it("widens the scope for a newly opened thread the scope hides", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        isSearching: false,
        scopedProjectKeys,
        nestedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });

  it("never widens for a thread whose reveal already completed", () => {
    // A remount's once-per-mount scroll must keep the scope the user chose.
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: null },
        routeKey: hiddenKey,
        isSearching: false,
        scopedProjectKeys,
        nestedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({ pendingKey: null, widensScope: false });
  });

  it("widens again for a thread reopened before the thread between them listed its row", () => {
    // The user scoped away from the open thread, then went to a thread whose row
    // never mounted, then came back.
    const reveal = { observedKey: hiddenKey, pendingKey: null };
    const resolve = (routeKey: string) =>
      resolveSidebarRouteReveal({
        reveal,
        routeKey,
        isSearching: false,
        scopedProjectKeys,
        nestedUnderParent: new Set(),
        findThread,
      });
    resolve("environment-test:unlisted");
    expect(resolve(hiddenKey)).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });

  it("holds a pending reveal without widening while searching", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: hiddenKey, pendingKey: hiddenKey },
        routeKey: hiddenKey,
        isSearching: true,
        scopedProjectKeys,
        nestedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: false });
  });
});

describe("shouldCreateNewThreadInCurrentProject", () => {
  it("opens the picker unless in a current project or only one open project exists", () => {
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: false,
        hasCurrentProject: true,
        openProjectGroupCount: 2,
        projectGroupCount: 3,
      }),
    ).toBe(true);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: true,
        hasCurrentProject: true,
        openProjectGroupCount: 2,
        projectGroupCount: 3,
      }),
    ).toBe(false);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: true,
        hasCurrentProject: true,
        openProjectGroupCount: 1,
        projectGroupCount: 1,
      }),
    ).toBe(true);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: false,
        hasCurrentProject: false,
        openProjectGroupCount: 2,
        projectGroupCount: 3,
      }),
    ).toBe(false);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: false,
        hasCurrentProject: false,
        openProjectGroupCount: 0,
        projectGroupCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: false,
        hasCurrentProject: false,
        openProjectGroupCount: 1,
        projectGroupCount: 3,
      }),
    ).toBe(true);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: false,
        hasCurrentProject: false,
        openProjectGroupCount: 0,
        projectGroupCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldCreateNewThreadInCurrentProject({
        shiftKey: true,
        hasCurrentProject: false,
        openProjectGroupCount: 2,
        projectGroupCount: 2,
      }),
    ).toBe(true);
  });
});

describe("commander sidebar pinning", () => {
  it("pins commander above pinned, settled, and snoozed, and restores previous section when unmarked", () => {
    expect(
      resolveSidebarThreadSection({
        commander: true,
        pinned: true,
        settled: true,
        snoozed: true,
      }),
    ).toBe("commander");

    expect(
      resolveSidebarThreadSection({
        commander: false,
        pinned: true,
        settled: false,
        snoozed: false,
      }),
    ).toBe("pinned");
  });

  it("excludes commander threads from drag reordering and drop targets", () => {
    const commander = makeThreadFixture({
      id: ThreadId.make("cmd-1"),
      commander: true,
      pinnedAt: "2026-03-09T09:00:00.000Z",
    });
    const normal = makeThreadFixture({ id: ThreadId.make("act-1") });
    const keys = resolveSidebarReorderableThreadKeys({
      threads: [commander, normal],
      serverConfigs: new Map([[commander.environmentId, { environment: {} } as never]]),
      connectedEnvironmentIds: [commander.environmentId],
    });
    expect(keys.draggableThreadKeys.has("environment-test:cmd-1")).toBe(false);
    expect(keys.draggableThreadKeys.has("environment-test:act-1")).toBe(true);

    const list: readonly SidebarListItem[] = [
      { kind: "thread", key: "cmd-1", section: "commander" },
      { kind: "marker", marker: "pinned-header" },
      { kind: "thread", key: "p1", section: "pinned" },
      { kind: "marker", marker: "pinned-divider" },
      { kind: "thread", key: "a1", section: "active" },
    ];
    expect(resolveSidebarDropTarget(list, "a1", "cmd-1")).toBeNull();
    expect(resolveSidebarDropTarget(list, "a1", "sidebar-marker-pinned-header")).toEqual({
      section: "pinned",
      pinnedOrder: ["a1", "p1"],
      activeOrder: [],
    });
  });
});

describe("attentionDismissVisitedAt", () => {
  const updatedAt = "2026-03-09T10:00:00.000Z";

  it("uses the latest server stamp, including a wake after updatedAt", () => {
    expect(
      attentionDismissVisitedAt(
        {
          updatedAt,
          latestRun: { completedAt: "2026-03-09T09:00:00.000Z" },
          runtime: { updatedAt: "2026-03-09T09:30:00.000Z" },
        },
        "2026-03-09T11:00:00.000Z",
      ),
    ).toBe("2026-03-09T11:00:00.000Z");
  });

  it("keeps updatedAt when the other stamps are earlier or missing", () => {
    expect(
      attentionDismissVisitedAt(
        { updatedAt, latestRun: { completedAt: null }, runtime: null },
        null,
      ),
    ).toBe(updatedAt);
  });
});

describe("resolveThreadAttention", () => {
  const visitedAt = "2026-03-09T10:00:00.000Z";
  const beforeVisit = "2026-03-09T09:00:00.000Z";
  const afterVisit = "2026-03-09T11:00:00.000Z";
  const base = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    interactionMode: "default" as const,
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
  };
  const run = (status: "completed" | "failed", completedAt: string | null) => ({
    runId: RunId.make("run-1"),
    status,
    requestedAt: null,
    startedAt: null,
    completedAt,
    assistantMessageId: null,
  });

  it("keeps blocking requests visible regardless of visits", () => {
    for (const [flag, category] of [
      ["hasPendingApprovals", "approval"],
      ["hasPendingUserInput", "input"],
    ] as const) {
      for (const lastVisitedAt of [null, beforeVisit, afterVisit]) {
        expect(resolveThreadAttention({ ...base, [flag]: true, lastVisitedAt })).toEqual({
          category,
          blocking: true,
          unseen: true,
        });
      }
    }
  });

  it("reads blocking from the raw request, excluding auth refresh and async questions", () => {
    expect(
      resolveThreadAttention({
        ...base,
        pendingRuntimeRequest: { kind: "user_input" },
      })?.category,
    ).toBe("input");
    expect(
      resolveThreadAttention({
        ...base,
        pendingRuntimeRequest: { kind: "user_input", blocking: false },
      }),
    ).toBeNull();
    expect(
      resolveThreadAttention({
        ...base,
        pendingRuntimeRequest: { kind: "auth_refresh" },
      }),
    ).toBeNull();
    expect(
      resolveThreadAttention({
        ...base,
        pendingRuntimeRequest: { kind: "permission" },
      })?.category,
    ).toBe("approval");
    expect(
      resolveThreadAttention({
        ...base,
        pendingRuntimeRequest: { kind: "permission", blocking: false },
      }),
    ).toBeNull();
  });

  it("marks failed runs unseen only past the visit watermark", () => {
    expect(
      resolveThreadAttention({
        ...base,
        latestRun: run("failed", afterVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "failed", blocking: false, unseen: true });
    expect(
      resolveThreadAttention({
        ...base,
        latestRun: run("failed", beforeVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "failed", blocking: false, unseen: false });
    expect(resolveThreadAttention({ ...base, latestRun: run("failed", beforeVisit) })).toEqual({
      category: "failed",
      blocking: false,
      unseen: true,
    });
  });

  it("keeps usage-limit failures in the limited category", () => {
    const runtime = {
      status: "failed" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit" as const,
      updatedAt: afterVisit,
    };
    expect(
      resolveThreadAttention({
        ...base,
        runtime,
        latestRun: run("failed", afterVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "limited", blocking: false, unseen: true });
    expect(resolveThreadAttention({ ...base, runtime, lastVisitedAt: visitedAt })?.unseen).toBe(
      true,
    );
    expect(
      resolveThreadAttention({
        ...base,
        runtime: { ...runtime, updatedAt: beforeVisit },
        lastVisitedAt: visitedAt,
      })?.unseen,
    ).toBe(false);
  });

  it("treats completions as seen when never opened, unlike failures", () => {
    expect(
      resolveThreadAttention({
        ...base,
        latestRun: run("completed", afterVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "completed", blocking: false, unseen: true });
    expect(
      resolveThreadAttention({
        ...base,
        latestRun: run("completed", beforeVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "completed", blocking: false, unseen: false });
    expect(resolveThreadAttention({ ...base, latestRun: run("completed", beforeVisit) })).toEqual({
      category: "completed",
      blocking: false,
      unseen: false,
    });
  });

  it("ignores ready plans and idle threads", () => {
    expect(
      resolveThreadAttention({
        ...base,
        hasActionableProposedPlan: true,
        latestRun: run("completed", beforeVisit),
        lastVisitedAt: visitedAt,
      }),
    ).toEqual({ category: "completed", blocking: false, unseen: false });
    expect(resolveThreadAttention(base)).toBeNull();
  });

  it("lets only non-blocking attention be dismissed", () => {
    const blocking = { category: "approval" as const, blocking: true, unseen: true };
    const failed = { category: "failed" as const, blocking: false, unseen: true };

    expect(isThreadAttentionDismissible({ attention: failed })).toBe(true);
    expect(isThreadAttentionDismissible({ attention: blocking })).toBe(false);
    expect(isThreadAttentionDismissible({ attention: undefined })).toBe(false);
  });

  it("adds to the status word only what it cannot say", () => {
    const approval = { category: "approval" as const, blocking: true, unseen: true };
    const failed = { category: "failed" as const, blocking: false, unseen: true };
    const held = (id: string, summary: string) => ({
      id: BotHeldActionId.make(id),
      threadId: ThreadId.make("thread-held"),
      category: "delete" as const,
      summary,
      createdAt: beforeVisit,
    });
    const instanceId = ProviderInstanceId.make("relay_work");
    const failedRuntime = {
      status: "failed" as const,
      activeRunId: null,
      providerInstanceId: instanceId,
      providerName: "Claude",
      lastError: "401",
      updatedAt: visitedAt,
    };

    expect(threadAttentionDetail({ attention: approval, thread: { runtime: null } })).toBeNull();
    expect(
      threadAttentionDetail({
        attention: approval,
        thread: { runtime: null, heldActions: [held("bot-held:1", "rm -rf dist")] },
      }),
    ).toBe("rm -rf dist");
    expect(
      threadAttentionDetail({
        attention: approval,
        thread: {
          runtime: null,
          heldActions: [held("bot-held:1", "rm -rf dist"), held("bot-held:2", "rm -rf build")],
        },
      }),
    ).toBe("rm -rf dist 等 2 项");
    expect(
      threadAttentionDetail({
        attention: failed,
        thread: {
          runtime: {
            ...failedRuntime,
            lastErrorClass: "auth_error",
            lastErrorRelay: { reason: "key_rejected", instanceId },
          },
        },
      }),
    ).toBe(RELAY_FAILURE_TEXT.key_rejected);
    expect(
      threadAttentionDetail({
        attention: failed,
        thread: { runtime: { ...failedRuntime, lastErrorClass: "provider_error" } },
      }),
    ).toBeNull();
    expect(threadAttentionDetail({ attention: failed, thread: { runtime: null } })).toBeNull();
  });
});

describe("resolveSidebarThreadState status × section consistency", () => {
  const visitedAt = "2026-03-09T10:00:00.000Z";
  const beforeVisit = "2026-03-09T09:00:00.000Z";
  const afterVisit = "2026-03-09T11:00:00.000Z";
  const runningRuntime = {
    status: "running" as const,
    activeRunId: RunId.make("run-live"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: afterVisit,
  };
  const completedRuntime = {
    ...runningRuntime,
    status: "completed" as const,
    activeRunId: null,
  };
  const makeRun = (status: "completed" | "failed" | "running", completedAt: string | null) => ({
    runId: RunId.make(`run-${status}`),
    status,
    requestedAt: beforeVisit,
    startedAt: beforeVisit,
    completedAt,
    assistantMessageId: null,
  });

  const matrix = [
    {
      name: "open completed thread leaves attention and shows no unread prompt",
      thread: makeThreadFixture({
        latestRun: makeRun("completed", afterVisit),
        runtime: completedRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: true,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "active",
      expectedStatus: "ready",
      expectedMarkLabel: null,
      expectedHoverLabel: "空闲",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "open seen failed thread leaves attention without reopen prompt",
      thread: makeThreadFixture({
        latestRun: makeRun("failed", beforeVisit),
        runtime: { ...runningRuntime, status: "failed", activeRunId: null, lastError: "boom" },
        lastVisitedAt: visitedAt,
      }),
      isRoute: true,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "active",
      expectedStatus: "failed",
      expectedMarkLabel: "出错了",
      expectedHoverLabel: "出错了",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "open thread with blocking approval stays in attention without click-to-open",
      thread: makeThreadFixture({
        hasPendingApprovals: true,
        runtime: runningRuntime,
      }),
      isRoute: true,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "approval",
      expectedMarkLabel: "等你批准",
      expectedHoverLabel: "等你批准",
      expectedHeld: "等你批准",
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "working-exit 2s grace stays running visually while in working shelf",
      thread: makeThreadFixture({
        latestRun: makeRun("completed", afterVisit),
        runtime: { ...runningRuntime, status: "completed", activeRunId: null },
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: true,
      expectedSection: "working",
      expectedStatus: "working",
      expectedMarkLabel: "运行中",
      expectedHoverLabel: "运行中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "idle runtime with awaited background work sits in working with waiting mark",
      thread: makeThreadFixture({
        latestRun: makeRun("completed", afterVisit),
        runtime: { ...runningRuntime, status: "idle", activeRunId: null },
        pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command", awaited: true }],
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "working",
      expectedStatus: "waiting",
      expectedMarkLabel: "等待中",
      expectedHoverLabel: "等待中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "blockedOnThreadWait with unseen prior run stays in working with waiting mark",
      thread: makeThreadFixture({
        blockedOnThreadWait: true,
        latestRun: makeRun("completed", afterVisit),
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "working",
      expectedStatus: "waiting",
      expectedMarkLabel: "等待中",
      expectedHoverLabel: "等待中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "non-blocking user_input request while running stays in working",
      thread: {
        ...makeThreadFixture({
          hasPendingUserInput: true,
          runtime: runningRuntime,
          lastVisitedAt: visitedAt,
        }),
        pendingRuntimeRequest: { kind: "user_input" as const, blocking: false },
      },
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "working",
      expectedStatus: "working",
      expectedMarkLabel: "运行中",
      expectedHoverLabel: "运行中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "running retry after prior failed run leaves attention and shows running",
      thread: makeThreadFixture({
        latestRun: makeRun("failed", beforeVisit),
        runtime: runningRuntime,
        lastVisitedAt: beforeVisit,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "working",
      expectedStatus: "working",
      expectedMarkLabel: "运行中",
      expectedHoverLabel: "运行中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "running continuation after prior unseen completed run stays in working",
      thread: makeThreadFixture({
        latestRun: makeRun("completed", afterVisit),
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "working",
      expectedStatus: "working",
      expectedMarkLabel: "运行中",
      expectedHoverLabel: "运行中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "unseen failed run with cleared runtime stays consistent across attention, dot, and hover card",
      thread: makeThreadFixture({
        latestRun: makeRun("failed", afterVisit),
        runtime: null,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "failed",
      expectedMarkLabel: "出错了",
      expectedHoverLabel: "出错了",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "settled thread with unseen completion stays in settled without unread mark",
      thread: makeThreadFixture({
        settledOverride: "settled",
        settledAt: afterVisit,
        latestRun: makeRun("completed", afterVisit),
        runtime: completedRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "settled",
      expectedStatus: "ready",
      expectedMarkLabel: null,
      expectedHoverLabel: "空闲",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "snoozed thread with unseen completion stays in snoozed without unread mark",
      thread: makeThreadFixture({
        snoozedUntil: "2099-01-01T00:00:00.000Z",
        snoozedAt: afterVisit,
        latestRun: makeRun("completed", afterVisit),
        runtime: completedRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "snoozed",
      expectedStatus: "ready",
      expectedMarkLabel: null,
      expectedHoverLabel: "空闲",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "settled thread with blocking approval moves to attention with approval state",
      thread: makeThreadFixture({
        settledOverride: "settled",
        settledAt: afterVisit,
        hasPendingApprovals: true,
        runtime: runningRuntime,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "approval",
      expectedMarkLabel: "等你批准",
      expectedHoverLabel: "等你批准",
      expectedHeld: "等你批准",
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "unseen completed non-route thread sits in attention with new-result mark",
      thread: makeThreadFixture({
        latestRun: makeRun("completed", afterVisit),
        runtime: completedRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "ready",
      expectedMarkLabel: "有新结果",
      expectedHoverLabel: "有新结果",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: true,
    },
    {
      name: "unopened thread asking for input sits in attention and says what it waits for",
      thread: makeThreadFixture({ hasPendingUserInput: true, runtime: runningRuntime }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "input",
      expectedMarkLabel: "等你回答",
      expectedHoverLabel: "等你回答",
      expectedHeld: "等你回答",
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "pinned thread that is running stays pinned and reads as running",
      thread: makeThreadFixture({
        pinnedAt: afterVisit,
        latestRun: makeRun("running", null),
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "pinned",
      expectedStatus: "working",
      expectedMarkLabel: "运行中",
      expectedHoverLabel: "运行中",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
    {
      name: "a bot with held actions waits in the attention section",
      thread: makeThreadFixture({
        commander: true,
        hasPendingApprovals: true,
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
        heldActions: [
          {
            id: BotHeldActionId.make("bot-held:1"),
            threadId: ThreadId.make("thread-held"),
            category: "delete" as const,
            summary: "Recursive delete: rm -rf dist",
            createdAt: beforeVisit,
          },
        ],
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "approval",
      expectedMarkLabel: "等你批准",
      expectedHoverLabel: "等你批准",
      expectedHeld: "等你批准",
      expectedDetail: "Recursive delete: rm -rf dist",
      expectedUnread: false,
    },
    {
      name: "an open bot thread with held actions stays there and keeps its mark",
      thread: makeThreadFixture({
        commander: true,
        hasPendingApprovals: true,
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
        heldActions: [
          {
            id: BotHeldActionId.make("bot-held:1"),
            threadId: ThreadId.make("thread-held"),
            category: "delete" as const,
            summary: "Recursive delete: rm -rf dist",
            createdAt: beforeVisit,
          },
        ],
      }),
      isRoute: true,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "attention",
      expectedStatus: "approval",
      expectedMarkLabel: "等你批准",
      expectedHoverLabel: "等你批准",
      expectedHeld: "等你批准",
      expectedDetail: "Recursive delete: rm -rf dist",
      expectedUnread: false,
    },
    {
      name: "a bot with only an ordinary approval request stays in the commander section",
      thread: makeThreadFixture({
        commander: true,
        hasPendingApprovals: true,
        runtime: runningRuntime,
        lastVisitedAt: visitedAt,
      }),
      isRoute: false,
      workingShelfEnabled: true,
      isWorkingGrace: false,
      expectedSection: "commander",
      expectedStatus: "approval",
      expectedMarkLabel: "等你批准",
      expectedHoverLabel: "等你批准",
      expectedHeld: null,
      expectedDetail: null,
      expectedUnread: false,
    },
  ] as const;

  it.each(matrix)("$name", (row) => {
    const resolved = resolveSidebarThreadState({
      thread: row.thread,
      lastVisitedAt: row.thread.lastVisitedAt ?? undefined,
      isRoute: row.isRoute,
      configLoaded: true,
      workingShelfEnabled: row.workingShelfEnabled,
      isWorkingGrace: row.isWorkingGrace,
      now: "2026-03-09T12:00:00.000Z",
    });
    expect(resolved.section).toBe(row.expectedSection);
    expect(resolved.status).toBe(row.expectedStatus);
    expect(resolved.rowMark?.label ?? null).toBe(row.expectedMarkLabel);
    expect(resolved.hoverDot.label).toBe(row.expectedHoverLabel);
    expect(resolved.heldLabel).toBe(row.expectedHeld);
    expect(resolved.attentionDetail).toBe(row.expectedDetail);
    expect(resolved.isUnread).toBe(row.expectedUnread);
    if (resolved.section === "attention") {
      expect(resolved.rowMark).not.toBeNull();
    }

    const rowPresentation = resolveSidebarRowPresentation({
      section: resolved.section,
      thread: row.thread,
      attention: resolved.attention,
      lastVisitedAt: row.thread.lastVisitedAt ?? undefined,
      isRoute: row.isRoute,
      isWoke: false,
    });
    expect(rowPresentation.status).toBe(resolved.status);
    expect(rowPresentation.rowMark).toEqual(resolved.rowMark);
    expect(rowPresentation.heldLabel).toBe(resolved.heldLabel);
    expect(rowPresentation.attentionDetail).toBe(resolved.attentionDetail);
    expect(rowPresentation.isUnread).toBe(resolved.isUnread);

    // Under its parent the same thread reports to that parent, so it never asks to be read.
    const nested = resolveSidebarRowPresentation({
      section: "active",
      thread: row.thread,
      attention: null,
      lastVisitedAt: row.thread.lastVisitedAt ?? undefined,
      isRoute: false,
      isWoke: false,
      nested: true,
    });
    expect(nested.isUnread).toBe(false);
    expect(nested.rowMark?.label).not.toBe("有新结果");
  });
});

describe("resolveSidebarOfflineBanner", () => {
  const localEnv = EnvironmentId.make("local");
  const macEnv = EnvironmentId.make("mac");
  const linuxEnv = EnvironmentId.make("linux");
  const labelMap = new Map<EnvironmentId, string>([
    [localEnv, "本机"],
    [macEnv, "MacBook"],
    [linuxEnv, "Linux 服务器"],
  ]);

  it("returns null when every visible thread environment is connected", () => {
    expect(
      resolveSidebarOfflineBanner({
        visibleThreads: [{ environmentId: localEnv }],
        disconnectedEnvironmentIds: new Set(),
        environmentLabelById: labelMap,
      }),
    ).toBeNull();
  });

  it("shows generic offline copy in single-environment setups and names the host when multiple exist", () => {
    expect(
      resolveSidebarOfflineBanner({
        visibleThreads: [{ environmentId: localEnv }],
        disconnectedEnvironmentIds: new Set([localEnv]),
        environmentLabelById: new Map([[localEnv, "本机"]]),
      }),
    ).toEqual({
      offlineEnvironmentIds: [localEnv],
      message: "电脑已断线，连上后处理",
    });

    expect(
      resolveSidebarOfflineBanner({
        visibleThreads: [{ environmentId: localEnv }, { environmentId: macEnv }],
        disconnectedEnvironmentIds: new Set([macEnv]),
        environmentLabelById: labelMap,
      }),
    ).toEqual({
      offlineEnvironmentIds: [macEnv],
      message: "MacBook 已断线，连上后处理",
    });

    expect(
      resolveSidebarOfflineBanner({
        visibleThreads: [{ environmentId: macEnv }, { environmentId: linuxEnv }],
        disconnectedEnvironmentIds: new Set([macEnv, linuxEnv]),
        environmentLabelById: labelMap,
      }),
    ).toEqual({
      offlineEnvironmentIds: [macEnv, linuxEnv],
      message: "2 台电脑已断线，连上后处理",
    });
  });
});

describe("buildSidebarListItems and shouldShowSidebarEmptyState", () => {
  const baseListInput = {
    commanderKeys: [] as const,
    visibleAttentionKeys: [] as const,
    attentionCount: 0,
    hiddenAttentionCount: 0,
    pinnedKeys: [] as const,
    activeKeys: ["local:a1"] as const,
    visibleWorkingKeys: [] as const,
    workingCount: 0,
    visibleSnoozedKeys: [] as const,
    snoozedCount: 0,
    renderedSettledKeys: [] as const,
    settledCount: 0,
    disconnectedGroups: [] as const,
    disconnectedCount: 0,
    isDragging: false,
  };

  it("omits zero-count headers including settled when idle, and reveals settled drop zone while dragging", () => {
    const idleItems = buildSidebarListItems(baseListInput);
    expect(idleItems).toEqual([
      { kind: "marker", marker: "pinned-header" },
      { kind: "marker", marker: "pinned-divider" },
      { kind: "marker", marker: "active-placeholder" },
      { kind: "thread", key: "local:a1", section: "active" },
    ]);

    const draggingItems = buildSidebarListItems({ ...baseListInput, isDragging: true });
    expect(
      draggingItems.some((item) => item.kind === "marker" && item.marker === "settled-header"),
    ).toBe(true);
    expect(
      draggingItems.some((item) => item.kind === "marker" && item.marker === "settled-placeholder"),
    ).toBe(true);

    const withSettled = buildSidebarListItems({
      ...baseListInput,
      settledCount: 1,
      renderedSettledKeys: ["local:s1"],
    });
    expect(
      withSettled.some((item) => item.kind === "marker" && item.marker === "settled-header"),
    ).toBe(true);
    expect(withSettled.some((item) => item.kind === "thread" && item.key === "local:s1")).toBe(
      true,
    );
  });

  it("never shows empty state when attention threads exist", () => {
    expect(
      shouldShowSidebarEmptyState({
        isSearchingThreads: false,
        visibleDraftSessionCount: 0,
        commanderCount: 0,
        attentionCount: 1,
        pinnedCount: 0,
        activeCount: 0,
        workingCount: 0,
        snoozedCount: 0,
        settledCount: 0,
        disconnectedCount: 0,
        hasProjectScope: false,
        settledShelfExpanded: true,
      }),
    ).toBe(false);

    expect(
      shouldShowSidebarEmptyState({
        isSearchingThreads: false,
        visibleDraftSessionCount: 0,
        commanderCount: 0,
        attentionCount: 0,
        pinnedCount: 0,
        activeCount: 0,
        workingCount: 0,
        snoozedCount: 0,
        settledCount: 0,
        disconnectedCount: 0,
        hasProjectScope: false,
        settledShelfExpanded: true,
      }),
    ).toBe(true);

    expect(
      shouldShowSidebarEmptyState({
        isSearchingThreads: false,
        visibleDraftSessionCount: 0,
        commanderCount: 0,
        attentionCount: 0,
        pinnedCount: 0,
        activeCount: 0,
        workingCount: 0,
        snoozedCount: 0,
        settledCount: 2,
        disconnectedCount: 0,
        hasProjectScope: true,
        settledShelfExpanded: false,
      }),
    ).toBe(true);
  });
});

describe("buildMultiSelectThreadMenuItems", () => {
  const presets = [
    { id: "hour", label: "1 小时后", whenLabel: "15:00", snoozedUntil: "2026-08-07T15:00:00Z" },
  ];
  const baseInput = {
    selectedCount: 3,
    totalSelectableCount: 5,
    pinnedCount: 0,
    canOperatePinned: true,
    unsettledCount: 2,
    canOperateUnsettled: true,
    snoozeableCount: 3,
    canOperateSnoozeable: true,
    snoozePresets: presets,
    titleRegenerationSupportedCount: 3,
    titleRegenerationInFlightCount: 0,
    canOperateRegeneratable: true,
    archiveableCount: 3,
    canOperateArchiveable: true,
    canOperateAll: true,
  };

  it("never emits unarchive and adjusts unpin across unpinned, partial, and all-pinned selections", () => {
    const hasUnarchive = (items: ReadonlyArray<{ readonly id: string }>) =>
      items.some((item) => item.id === "unarchive");
    const allUnpinned = buildMultiSelectThreadMenuItems(baseInput);
    expect(hasUnarchive(allUnpinned)).toBe(false);
    expect(allUnpinned.some((item) => item.id === "unpin")).toBe(false);
    expect(allUnpinned.find((item) => item.id === "select-all")?.label).toBe("全选当前列表");
    expect(allUnpinned.find((item) => item.id === "delete")).toMatchObject({
      label: "删除（3）",
      destructive: true,
      separatorBefore: true,
    });

    const partialPinned = buildMultiSelectThreadMenuItems({ ...baseInput, pinnedCount: 1 });
    expect(hasUnarchive(partialPinned)).toBe(false);
    expect(partialPinned.find((item) => item.id === "unpin")).toMatchObject({
      id: "unpin",
      label: "取消置顶（1）",
      disabled: false,
    });

    const allPinned = buildMultiSelectThreadMenuItems({ ...baseInput, pinnedCount: 3 });
    expect(hasUnarchive(allPinned)).toBe(false);
    expect(allPinned.find((item) => item.id === "unpin")).toMatchObject({
      id: "unpin",
      label: "取消置顶（3）",
      disabled: false,
    });
  });

  it("hides inapplicable actions and explains disabled archive when all selected threads are running", () => {
    const allSettled = buildMultiSelectThreadMenuItems({
      ...baseInput,
      totalSelectableCount: 3,
      unsettledCount: 0,
      snoozeableCount: 0,
      titleRegenerationSupportedCount: 0,
      archiveableCount: 0,
    });
    expect(allSettled.some((item) => item.id === "settle")).toBe(false);
    expect(allSettled.some((item) => item.id === "snooze")).toBe(false);
    expect(allSettled.some((item) => item.id === "regenerate-title")).toBe(false);
    expect(allSettled.some((item) => item.id === "select-all")).toBe(false);
    expect(allSettled.some((item) => String(item.id) === "unarchive")).toBe(false);
    expect(allSettled.find((item) => item.id === "archive")).toMatchObject({
      id: "archive",
      label: "归档（3）",
      disabled: true,
      detail: "运行中，请先停止",
    });

    const partialRunning = buildMultiSelectThreadMenuItems({
      ...baseInput,
      archiveableCount: 2,
    });
    expect(partialRunning.find((item) => item.id === "archive")).toMatchObject({
      id: "archive",
      label: "归档（2）",
      disabled: false,
    });
  });
});

describe("countArchivedThreadsInScope", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const archivedAt = DateTime.makeUnsafe("2026-03-01T00:00:00.000Z");
  const snap = (
    environmentId: EnvironmentId,
    threads: Array<{
      id: string;
      projectId: string;
      archivedAt: DateTime.Utc | null;
      deletedAt?: DateTime.Utc | null;
    }>,
  ) => ({
    environmentId,
    snapshot: {
      projects: [],
      threads: threads.map((t) => ({
        ...makeThreadFixture({
          environmentId,
          id: ThreadId.make(t.id),
          projectId: ProjectId.make(t.projectId),
        }).source,
        archivedAt: t.archivedAt,
        deletedAt: t.deletedAt ?? null,
      })),
    },
  });

  it("counts unique archived non-deleted threads within optional project scope", () => {
    const snapshots = [
      snap(envA, [
        { id: "arch-1", projectId: "p1", archivedAt },
        { id: "arch-2", projectId: "p2", archivedAt },
        { id: "active-1", projectId: "p1", archivedAt: null },
        { id: "deleted-1", projectId: "p1", archivedAt, deletedAt: archivedAt },
      ]),
      snap(envB, [
        { id: "arch-1", projectId: "p1", archivedAt },
        { id: "arch-3", projectId: "p2", archivedAt },
      ]),
    ];

    expect(countArchivedThreadsInScope({ snapshots: [], scopedProjectKeys: null })).toBe(0);
    expect(countArchivedThreadsInScope({ snapshots, scopedProjectKeys: null })).toBe(4);
    expect(
      countArchivedThreadsInScope({
        snapshots,
        scopedProjectKeys: new Set(["env-a:p1", "env-b:p1"]),
      }),
    ).toBe(2);
  });
});

describe("sidebarProjectScopeLabel", () => {
  it.each([
    [[], undefined, "所有项目"],
    [["app"], "app", "app"],
    [["app", "api"], undefined, "已选 2 个项目"],
  ] as const)("names the visible scope", (keys, oneLabel, expected) => {
    expect(sidebarProjectScopeLabel({ selectedCount: keys.length, oneLabel })).toBe(expected);
  });
});

describe("filterSidebarV2VisibleThreads", () => {
  it("hides never-messaged empty threads except the active route row, while keeping messaged siblings", () => {
    const emptyHidden = makeThreadFixture({
      id: ThreadId.make("empty-hidden"),
      environmentId: localEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: "新会话",
    });
    const emptyRoute = makeThreadFixture({
      id: ThreadId.make("empty-route"),
      environmentId: localEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: "打开中的空会话",
    });
    const messagedA = makeThreadFixture({
      id: ThreadId.make("messaged-a"),
      environmentId: localEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: "同名会话",
      turnCount: 1,
    });
    const messagedB = makeThreadFixture({
      id: ThreadId.make("messaged-b"),
      environmentId: localEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: "同名会话",
      latestUserMessageAt: "2026-03-09T10:01:00.000Z",
    });

    const routeRowThreadKey = `${localEnvironmentId}:${emptyRoute.id}`;
    const visible = filterSidebarV2VisibleThreads(
      [emptyHidden, emptyRoute, messagedA, messagedB],
      null,
      new Set(),
      routeRowThreadKey,
    );

    expect(visible.map((thread) => thread.id)).toEqual([emptyRoute.id, messagedA.id, messagedB.id]);
  });
});

describe("computer filter", () => {
  const mac = EnvironmentId.make("mac");
  const local = EnvironmentId.make("local");
  const row = (environmentId: EnvironmentId, id: string) => ({
    environmentId,
    id: ThreadId.make(id),
  });

  it("only applies while two computers are known and the stored one is among them", () => {
    const both = [local, mac];
    expect(resolveSidebarEnvironmentFilter({ stored: null, environmentIds: both })).toBe(null);
    expect(resolveSidebarEnvironmentFilter({ stored: "mac", environmentIds: both })).toBe(mac);
    expect(resolveSidebarEnvironmentFilter({ stored: "mac", environmentIds: [local] })).toBe(null);
    expect(resolveSidebarEnvironmentFilter({ stored: "gone", environmentIds: both })).toBe(null);
  });

  it("splits rows by computer, keeps the open row and returns the input without a filter", () => {
    const rows = [row(local, "a"), row(mac, "b"), row(mac, "c")];
    const split = splitSidebarThreadsByEnvironmentFilter(rows, local, "mac:c");
    expect(split.shown).toEqual([rows[0], rows[2]]);
    expect(split.hidden).toEqual([rows[1]]);
    expect(splitSidebarThreadsByEnvironmentFilter(rows, null, null).shown).toBe(rows);
  });
});

describe("disconnected column", () => {
  const mac = EnvironmentId.make("mac");
  const linux = EnvironmentId.make("linux");
  const local = EnvironmentId.make("local");
  const row = (environmentId: EnvironmentId, id: string) => ({
    environmentId,
    id: ThreadId.make(id),
  });
  const labels = new Map<EnvironmentId, string>([
    [mac, "MacBook"],
    [linux, "Linux 台式机"],
  ]);

  it("splits rows by their computer and returns the same rows when nothing is out", () => {
    const rows = [row(local, "a"), row(mac, "b"), row(linux, "c")];
    const split = splitSidebarThreadsByConnection(rows, new Set([mac, linux]));
    expect(split.connected).toEqual([rows[0]]);
    expect(split.disconnected).toEqual([rows[1], rows[2]]);
    expect(splitSidebarThreadsByConnection(rows, new Set()).connected).toBe(rows);
  });

  it("groups the column by computer in name order and sorts rows inside each group", () => {
    const rows = [row(mac, "m2"), row(linux, "l1"), row(mac, "m1")];
    const groups = groupDisconnectedThreads(rows, labels, (group) =>
      group.toSorted((left, right) => left.id.localeCompare(right.id)),
    );
    expect(groups.map((group) => [group.label, group.threads.map((thread) => thread.id)])).toEqual([
      ["Linux 台式机", ["l1"]],
      ["MacBook", ["m1", "m2"]],
    ]);
  });

  it("names a computer with no known label by its id", () => {
    const [group] = groupDisconnectedThreads([row(mac, "m1")], new Map(), (group) => group);
    expect(group!.label).toBe("mac");
  });

  const baseInput = {
    commanderKeys: [],
    visibleAttentionKeys: [],
    attentionCount: 0,
    hiddenAttentionCount: 0,
    pinnedKeys: [],
    activeKeys: ["local:a1"],
    visibleWorkingKeys: [],
    workingCount: 0,
    visibleSnoozedKeys: [],
    snoozedCount: 0,
    renderedSettledKeys: [],
    settledCount: 0,
    isDragging: false,
  };
  const markerIndex = (items: readonly SidebarListItem[], marker: SidebarListMarker) =>
    items.findIndex((item) => item.kind === "marker" && item.marker === marker);

  it("lists the column last, a header then each computer's marker and rows", () => {
    const items = buildSidebarListItems({
      ...baseInput,
      settledCount: 1,
      renderedSettledKeys: ["local:s1"],
      disconnectedCount: 2,
      disconnectedGroups: [
        { environmentId: linux, label: "Linux 台式机", keys: ["linux:l1"] },
        { environmentId: mac, label: "MacBook", keys: ["mac:m1"] },
      ],
    });
    expect(items.slice(-5)).toEqual([
      { kind: "marker", marker: "disconnected-header" },
      { kind: "marker", marker: "disconnected-env:linux" },
      { kind: "thread", key: "linux:l1", section: "disconnected" },
      { kind: "marker", marker: "disconnected-env:mac" },
      { kind: "thread", key: "mac:m1", section: "disconnected" },
    ]);
    expect(markerIndex(items, "settled-header")).toBeLessThan(
      markerIndex(items, "disconnected-header"),
    );
  });

  it("keeps the header while collapsed and shows no column when nothing is out", () => {
    const collapsed = buildSidebarListItems({
      ...baseInput,
      disconnectedCount: 3,
      disconnectedGroups: [],
    });
    expect(collapsed.at(-1)).toEqual({ kind: "marker", marker: "disconnected-header" });
    const none = buildSidebarListItems({
      ...baseInput,
      disconnectedCount: 0,
      disconnectedGroups: [],
    });
    expect(markerIndex(none, "disconnected-header")).toBe(-1);
  });

  it("is not an empty sidebar when only the column has rows", () => {
    const empty = {
      isSearchingThreads: false,
      visibleDraftSessionCount: 0,
      commanderCount: 0,
      attentionCount: 0,
      pinnedCount: 0,
      activeCount: 0,
      workingCount: 0,
      snoozedCount: 0,
      settledCount: 0,
      hasProjectScope: false,
      settledShelfExpanded: true,
    };
    expect(shouldShowSidebarEmptyState({ ...empty, disconnectedCount: 0 })).toBe(true);
    expect(shouldShowSidebarEmptyState({ ...empty, disconnectedCount: 1 })).toBe(false);
  });

  it("takes no drops: a row dragged over the column has no target, and none starts from it", () => {
    const items = buildSidebarListItems({
      ...baseInput,
      activeKeys: ["local:a1", "local:a2"],
      disconnectedCount: 1,
      disconnectedGroups: [{ environmentId: mac, label: "MacBook", keys: ["mac:m1"] }],
    });
    expect(resolveSidebarDropTarget(items, "local:a1", "local:a2")).not.toBeNull();
    expect(resolveSidebarDropTarget(items, "local:a1", "mac:m1")).toBeNull();
    expect(
      resolveSidebarDropTarget(items, "local:a1", sidebarMarkerId("disconnected-env:mac")),
    ).toBeNull();
    expect(resolveSidebarDropTarget(items, "mac:m1", "local:a1")).toBeNull();
  });

  it("shows a row in the column as not live: no spinner, no unread mark, a plain status", () => {
    const running = makeThreadFixture({
      environmentId: mac,
      id: ThreadId.make("m-running"),
      runtime: null,
      latestRun: {
        runId: RunId.make("run-running"),
        status: "running",
        requestedAt: null,
        startedAt: "2026-03-09T10:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const presentation = resolveSidebarRowPresentation({
      section: "disconnected",
      thread: running,
      attention: null,
      lastVisitedAt: null,
      isRoute: false,
      isWoke: false,
    });
    expect(presentation).toMatchObject({ isUnread: false, rowMark: null, statusLabel: "未连接" });
  });
});

describe("resolveBannerOfflineEnvironmentIds", () => {
  const primary = EnvironmentId.make("primary");
  const remote = EnvironmentId.make("remote");
  it("adds the primary computer once it is not connected, and only then", () => {
    const base = { disconnectedEnvironmentIds: new Set([remote]), primaryEnvironmentId: primary };
    expect([
      ...resolveBannerOfflineEnvironmentIds({ ...base, connectedEnvironmentIds: [] }),
    ]).toEqual([remote, primary]);
    const connected = resolveBannerOfflineEnvironmentIds({
      ...base,
      connectedEnvironmentIds: [primary],
    });
    expect(connected).toBe(base.disconnectedEnvironmentIds);
    expect(
      resolveBannerOfflineEnvironmentIds({
        ...base,
        primaryEnvironmentId: null,
        connectedEnvironmentIds: [],
      }),
    ).toBe(base.disconnectedEnvironmentIds);
  });
});
