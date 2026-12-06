import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useDiffPanelStore } from "../diffPanelStore";
import { useRightPanelStore } from "../rightPanelStore";
import {
  reportComposerSendFailure,
  useComposerSendFailureStore,
} from "../components/chat/composerSendFailureStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  serverConfig: {
    shellThreadFamilies: false,
    environment: { capabilities: { threadTrash: undefined as boolean | undefined } },
  },
  familyLookupFails: false,
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    lineage: { parentThreadId: ThreadId | null; sideChat?: boolean };
    session: { status: "ready" | "stopped" } | null;
    latestTurn: null;
  }[],
  familyThreads: [] as {
    id: ThreadId;
    lineage: { parentThreadId: ThreadId | null; sideChat?: boolean };
  }[],
  requests: [] as {
    action: string;
    environmentId: string;
    input: { threadId?: string; threadIds?: ThreadId[] };
  }[],
  localEffects: [] as string[],
  confirm: vi.fn<(message: string, options: unknown) => Promise<boolean>>(),
  confirmChecked: true,
  toasts: [] as string[],
  afterRequest: undefined as ((action: string) => void) | undefined,
  sessionLookupFails: false,
  batchStatus: "deleted" as "deleted" | "applied",
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    state: { location: { href: "/" }, matches: [] },
    history: { subscribe: () => () => {} },
    navigate: async () => {},
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: {
      environmentId: string;
      input: { threadId?: string; threadIds?: ThreadId[] };
    }) => {
      state.requests.push({ action, ...request });
      const scope =
        action === "removeWorktree" ? AuthSourceControlWriteScope : AuthOrchestrationOperateScope;
      if (!state.scopes.get(request.environmentId)?.has(scope)) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      state.afterRequest?.(action);
      return AsyncResult.success(
        action === "batch"
          ? {
              batch: {
                items: (request.input.threadIds ?? []).map((threadId) => ({
                  threadId,
                  status: state.batchStatus,
                })),
              },
            }
          : undefined,
      );
    },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (family: unknown) => async (environmentId: string) =>
    family === "threadFamily"
      ? state.familyLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Family lookup failed")))
        : AsyncResult.success({ threads: state.familyThreads })
      : state.sessionLookupFails
        ? AsyncResult.failure(Cause.fail(new Error("Session lookup failed")))
        : AsyncResult.success({
            authenticated: true,
            scopes: [...(state.scopes.get(environmentId) ?? [])],
            auth: { serverUpdateScope: "environment:maintain" },
          }),
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { threadFamily: "threadFamily" },
}));
vi.mock("./useThreadTrashCommands", () => ({
  useThreadTrashCommands: () => ({
    restoreDeletedThread: async (restored: { environmentId: string; threadId: string }) => {
      state.requests.push({ action: "restore", environmentId: restored.environmentId, input: {} });
      return AsyncResult.success(undefined);
    },
  }),
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.serverConfig]])),
  };
});
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "batch",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "reorderPin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: { removeWorktree: "removeWorktree", refreshStatus: "refreshStatus" },
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
}));
vi.mock("../components/Sidebar.logic", () => ({
  getFallbackThreadIdAfterDelete: () => null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../composerDraftStore", () => ({
  composerTargetKey: (ref: ScopedThreadRef | string) =>
    typeof ref === "string" ? ref : `${ref.environmentId}:${ref.threadId}`,
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: (ref: ScopedThreadRef) =>
        state.localEffects.push(`clear-draft:${ref.threadId}`),
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../terminalUiStateStore", () => ({
  useTerminalUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      clearTerminalUiState: () => state.localEffects.push("clear-terminal-ui"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: (ref: ScopedThreadRef) =>
    state.localEffects.push(`release-uploads:${ref.threadId}`),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    dialogs: {
      confirm: state.confirm,
      confirmWithCheckbox: async (message: string, options: unknown) => ({
        confirmed: await state.confirm(message, options),
        checked: state.confirmChecked,
      }),
    },
  }),
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => null,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string }) => {
      if (toast.title) state.toasts.push(toast.title);
      return "toast";
    },
    update: () => {},
    close: () => {},
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
    }),
}));

import { useThreadActions } from "./useThreadActions";
import { useThreadUndoNotice } from "./showThreadUndoNotice";

function seedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().show(ref);
  useDiffPanelStore.getState().selectGitScope(ref, "branch");
}

function threadPanelStatePresence(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  return {
    rightPanel: key in useRightPanelStore.getState().byThreadKey,
    diffPanel: key in useDiffPanelStore.getState().byThreadKey,
  };
}
const panelStateKept = { rightPanel: true, diffPanel: true };
const panelStateCleared = { rightPanel: false, diffPanel: false };

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
  {
    name: "reorderPin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.reorderPinnedThread(ref, "b"),
  },
] as const;

beforeEach(() => {
  state.serverConfig.shellThreadFamilies = false;
  state.serverConfig.environment.capabilities.threadTrash = undefined;
  state.familyLookupFails = false;
  state.familyThreads = [];
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "会话",
      worktreePath: null,
      lineage: { parentThreadId: null },
      session: null,
      latestTurn: null,
    },
  ];
  state.requests = [];
  state.localEffects = [];
  state.confirm.mockReset().mockResolvedValue(true);
  state.confirmChecked = true;
  state.toasts = [];
  state.afterRequest = undefined;
  state.sessionLookupFails = false;
  state.batchStatus = "deleted";
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  useComposerSendFailureStore.setState({}, true);
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)("$name rechecks a retained callback after revocation", async ({ run }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const actions = useThreadActions();
    state.scopes.get(secondary)!.clear();
    await run(actions, target);
    expect(state.requests).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it("batch archive without the grant sends nothing and shows no undo notice", async () => {
    const outcome = await useThreadActions().archiveThreads([
      { environmentId: secondary, id: target.threadId },
    ]);
    expect([...outcome.archivedKeys]).toEqual([]);
    expect(outcome.failures).toEqual(["此连接无法修改会话。"]);
    expect(state.requests).toEqual([]);
    expect(state.toasts).toEqual([]);
  });

  it.each(["confirmAndDeleteThread"] as const)(
    "%s blocks a forbidden confirmation",
    async (action) => {
      await useThreadActions()[action](target);
      expect(state.confirm).not.toHaveBeenCalled();
      expect(state.requests).toEqual([]);
    },
  );

  it.each(["confirmAndDeleteThread"] as const)(
    "%s rechecks after the confirmation",
    async (action) => {
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      const confirmation = deferred<boolean>();
      state.confirm.mockReturnValue(confirmation.promise);
      const result = useThreadActions()[action](target);
      expect(state.confirm).toHaveBeenCalledOnce();
      state.scopes.get(secondary)!.clear();
      confirmation.resolve(true);
      await result;
      expect(state.requests).toEqual([]);
      expect(state.localEffects).toEqual([]);
    },
  );

  it("names an archived thread in its delete confirmation and preserves it on cancel", async () => {
    state.threads = [];
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue(false);
    await useThreadActions().confirmAndDeleteThread(target, "Archived release notes");
    expect(state.confirm).toHaveBeenCalledWith(
      "“Archived release notes”的所有消息和记录会被永久删除，无法恢复。想保留的话请改用归档。",
      { title: "删除这个会话？", confirmLabel: "删除", variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("clears the deleted thread's send failure without touching another thread", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads = [];
    reportComposerSendFailure(target, { title: "无法发送", actions: [] });
    const other = scopeThreadRef(secondary, ThreadId.make("other"));
    reportComposerSendFailure(other, { title: "保留", actions: [] });

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");

    const failures = useComposerSendFailureStore.getState();
    expect(failures[scopedThreadKey(target)]).toBeUndefined();
    expect(failures[scopedThreadKey(other)]?.[0]?.title).toBe("保留");
  });

  it("batch delete clears deleted threads and their side chats only", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const parent = state.threads[0]!;
    const sideChat = scopeThreadRef(secondary, ThreadId.make("side-chat"));
    const other = scopeThreadRef(secondary, ThreadId.make("other"));
    state.threads.push({
      ...parent,
      id: sideChat.threadId,
      lineage: { parentThreadId: parent.id, sideChat: true },
    });
    reportComposerSendFailure(target, { title: "主会话", actions: [] });
    reportComposerSendFailure(sideChat, { title: "侧聊", actions: [] });
    reportComposerSendFailure(other, { title: "保留", actions: [] });

    const outcome = await useThreadActions().deleteThreads([
      { environmentId: secondary, id: target.threadId },
    ]);

    expect(outcome.failures).toEqual([]);
    const failures = useComposerSendFailureStore.getState();
    expect(failures[scopedThreadKey(target)]).toBeUndefined();
    expect(failures[scopedThreadKey(sideChat)]).toBeUndefined();
    expect(failures[scopedThreadKey(other)]?.[0]?.title).toBe("保留");
  });
  it("deletes an archived thread only with its own environment's grant", async () => {
    state.serverConfig.shellThreadFamilies = true;
    state.familyThreads = [
      {
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: target.threadId, sideChat: true },
      },
      { id: ThreadId.make("fork"), lineage: { parentThreadId: target.threadId } },
      {
        id: ThreadId.make("other-side-chat"),
        lineage: { parentThreadId: ThreadId.make("other-parent"), sideChat: true },
      },
    ];
    state.threads = [];
    seedThreadPanelState(target);
    const actions = useThreadActions();
    await actions.deleteThread(target);
    expect(state.requests).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
    expect(state.localEffects).toEqual([
      "release-uploads:thread",
      "clear-draft:thread",
      "release-uploads:side-chat",
      "clear-draft:side-chat",
      "refresh-archive",
      "clear-terminal-ui",
    ]);
    expect(state.localEffects).not.toContain("clear-draft:fork");
    expect(state.localEffects).not.toContain("clear-draft:other-side-chat");

    // The family read only finds drafts to clear; it never blocks the delete.
    state.familyLookupFails = true;
    state.requests = [];
    state.localEffects = [];
    expect((await actions.deleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(state.localEffects).toContain("clear-draft:thread");
  });

  it("stops before delete and local cleanup when permission is revoked during session stop", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.session = { status: "ready" };
    state.afterRequest = () => state.scopes.get(secondary)!.clear();
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Failure");
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession"]);
    expect(state.localEffects).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
  });

  it.each([
    { reason: "without source-control permission", sessionLookupFails: false },
    { reason: "when the permission lookup fails", sessionLookupFails: true },
  ])("deletes a worktree thread and keeps its worktree $reason", async ({ sessionLookupFails }) => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.sessionLookupFails = sessionLookupFails;
    seedThreadPanelState(target);
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(state.localEffects).toContain("clear-terminal-ui");
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
  });

  it("clears the drafts of the side chats deleted with it", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const parent = state.threads[0]!;
    state.threads.push(
      {
        ...parent,
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: parent.id, sideChat: true },
      },
      { ...parent, id: ThreadId.make("fork"), lineage: { parentThreadId: parent.id } },
    );
    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
    expect(state.localEffects).toEqual(
      expect.arrayContaining(["release-uploads:side-chat", "clear-draft:side-chat"]),
    );
    expect(state.localEffects).not.toContain("clear-draft:fork");
  });

  it("clears side chat send failures during cascading thread deletion", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const parent = state.threads[0]!;
    const sideChat = scopeThreadRef(secondary, ThreadId.make("side-chat"));
    const fork = scopeThreadRef(secondary, ThreadId.make("fork"));
    state.threads.push(
      {
        ...parent,
        id: sideChat.threadId,
        lineage: { parentThreadId: parent.id, sideChat: true },
      },
      { ...parent, id: fork.threadId, lineage: { parentThreadId: parent.id } },
    );
    reportComposerSendFailure(target, { title: "主会话", actions: [] });
    reportComposerSendFailure(sideChat, { title: "侧聊", actions: [] });
    reportComposerSendFailure(fork, { title: "保留", actions: [] });

    expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");

    const failures = useComposerSendFailureStore.getState();
    expect(failures[scopedThreadKey(target)]).toBeUndefined();
    expect(failures[scopedThreadKey(sideChat)]).toBeUndefined();
    expect(failures[scopedThreadKey(fork)]?.[0]?.title).toBe("保留");
  });

  it.each([
    { name: "cancelled", confirmed: false, checked: true, actions: [] as string[] },
    { name: "left unchecked", confirmed: true, checked: false, actions: ["stopSession", "delete"] },
    {
      name: "checked",
      confirmed: true,
      checked: true,
      actions: ["stopSession", "delete", "removeWorktree", "refreshStatus"],
    },
  ])(
    "asks once about the thread and its worktree; $name",
    async ({ confirmed, checked, actions }) => {
      state.scopes
        .get(secondary)!
        .add(AuthOrchestrationOperateScope)
        .add(AuthSourceControlWriteScope);
      state.threads[0]!.worktreePath = "/worktrees/thread";
      state.confirm.mockResolvedValue(confirmed);
      state.confirmChecked = checked;
      const result = await useThreadActions().deleteThread(target, {
        confirmDeletion: { threadTitle: "Thread" },
      });
      expect(result._tag).toBe("Success");
      expect(state.confirm).toHaveBeenCalledOnce();
      expect(state.confirm).toHaveBeenCalledWith(
        expect.stringContaining("thread"),
        expect.objectContaining({
          title: "删除这个会话？",
          confirmLabel: "删除",
          checkbox: { label: "同时删除它的工作树" },
        }),
      );
      expect(state.requests.map((request) => request.action)).toEqual(actions);
    },
  );

  it("does not request worktree removal after its grant is revoked during delete", async () => {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    state.afterRequest = () => state.scopes.get(secondary)!.delete(AuthSourceControlWriteScope);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await useThreadActions().deleteThread(target, {
        confirmDeletion: { threadTitle: "Thread" },
      });
      expect(result._tag).toBe("Success");
      expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
      expect(state.toasts).toContain("无法删除工作树");
      expect(state.localEffects).toContain("clear-terminal-ui");
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("deleting where deleted threads are kept", () => {
  // The Undo notice expires on a timer; running it out keeps one test's notice from the next.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });
  const grantAll = () =>
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);

  it("deletes without asking, leaves the worktree, and offers an Undo that restores it", async () => {
    grantAll();
    state.serverConfig.environment.capabilities.threadTrash = true;
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const result = await useThreadActions().deleteThread(target, {
      confirmDeletion: { threadTitle: "Thread" },
    });
    expect(result._tag).toBe("Success");
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Deleted", count: 1 });
    await useThreadUndoNotice.getState().notice!.undo();
    expect(state.requests.map((request) => request.action)).toEqual([
      "stopSession",
      "delete",
      "restore",
    ]);
  });

  it("still asks first on a server that deletes for good", async () => {
    grantAll();
    const result = await useThreadActions().deleteThread(target, {
      confirmDeletion: { threadTitle: "Thread" },
    });
    expect(result._tag).toBe("Success");
    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining("永久删除"),
      expect.objectContaining({ title: "删除这个会话？" }),
    );
    expect(useThreadUndoNotice.getState().notice?.action).not.toBe("Deleted");
  });

  it("does not offer an Undo when the delete is refused", async () => {
    state.serverConfig.environment.capabilities.threadTrash = true;
    const result = await useThreadActions().deleteThread(target, {
      confirmDeletion: { threadTitle: "Thread" },
    });
    expect(result._tag).toBe("Failure");
    expect(useThreadUndoNotice.getState().notice?.action).not.toBe("Deleted");
  });

  it("batch delete keeps worktrees and offers one Undo only for kept servers", async () => {
    grantAll();
    state.batchStatus = "applied";
    state.threads[0]!.worktreePath = "/worktrees/thread";
    const kept = state.serverConfig.environment.capabilities;
    kept.threadTrash = true;
    const deleted = await useThreadActions().deleteThreads([
      { environmentId: secondary, id: target.threadId },
    ]);
    expect(deleted.failures).toEqual([]);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.requests.map((request) => request.action)).toEqual(["batch"]);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Deleted", count: 1 });
    await useThreadUndoNotice.getState().notice!.undo();
    expect(state.requests.at(-1)?.action).toBe("restore");
  });
});
