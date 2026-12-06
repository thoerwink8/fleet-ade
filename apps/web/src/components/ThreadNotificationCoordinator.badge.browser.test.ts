import type { AnyRouter } from "@tanstack/react-router";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications" as "off" | "notifications" | "sound" | "notifications-and-sound",
  soundEnabled: true,
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
  presenceEvents: [] as string[],
  frame: 0,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      clientPresence: ((target: { environmentId: string }) =>
        presenceAtom(target.environmentId)) as never,
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    notificationSoundEnabled: state.soundEnabled,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: vi.fn(),
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
// A fixed instant far past any mount time, so a fresh frame always postdates the mount.
const FRESH_FRAME_EPOCH = 4_000_000_000_000;
const presenceAtom = Atom.family((_id: string) => Atom.make<unknown>(AsyncResult.initial()));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  state.presenceEvents = [];
  const subscribe = testRegistry.subscribe.bind(testRegistry);
  // The presence atom is a plain atom, so mounts and unmounts are watched where the coordinator makes them.
  stack.use(
    vi.spyOn(testRegistry, "subscribe").mockImplementation(((atom: unknown, ...rest: never[]) => {
      const id = ["one", "two"].find((candidate) => presenceAtom(candidate) === atom);
      const unsubscribe = (subscribe as (...args: unknown[]) => () => void)(atom, ...rest);
      if (id === undefined) return unsubscribe;
      state.presenceEvents.push(`mount:${id}`);
      return () => {
        state.presenceEvents.push(`unmount:${id}`);
        unsubscribe();
      };
    }) as never),
  );
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.soundEnabled = true;
  state.inApp = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(presenceAtom("one"), AsyncResult.initial());
  registry.set(presenceAtom("two"), AsyncResult.initial());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setOthersInUse: (environmentId: string, othersInUse: boolean) =>
      testRegistry.set(
        presenceAtom(environmentId),
        AsyncResult.waiting(
          AsyncResult.success({ othersInUse }, { timestamp: FRESH_FRAME_EPOCH + ++state.frame }),
        ),
      ),
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "等你批准" : "等你回答";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["会话已完成"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it("keeps the banner and badge when notification sound is switched off", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  const shouldPlay = state.sound.mock.calls[0]![1] as () => boolean;
  expect(shouldPlay()).toBe(true);
  expect(TestNotification.sent[0]!.options.silent).toBe(true);
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.soundEnabled = false;
  expect(shouldPlay()).toBe(false);
  state.sound.mockClear();
  app.changeSettings();
  expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(state.sound).not.toHaveBeenCalled();
  expect(TestNotification.sent.map((sent) => sent.title)).toContain("会话已完成");
  expect(TestNotification.sent.at(-1)!.options.silent).toBe(true);
  expect(state.badge).toHaveBeenLastCalledWith(1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(titles()).toEqual(["会话已完成"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["会话已完成"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["会话已完成"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["会话已完成"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["会话已完成", "会话已完成"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "等你批准",
      "会话已完成",
      flag === "hasPendingApprovals" ? "等你批准" : "等你回答",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "等你批准",
      "会话已完成",
      flag === "hasPendingApprovals" ? "等你批准" : "等你回答",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
  },
);

it("opening a thread closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(2).flat().toSorted()).toEqual([
    "one-other",
    "two-completed",
  ]);
});

const completedShell = (completedAt: string) =>
  shell({ latestTurn: { turnId: "turn", state: "completed", completedAt } });

it("holds back a completion while the server says another client is in use, but not a request for the person", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  app.setOthersInUse("one", true);
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  expect(TestNotification.sent).toEqual([]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["等你批准"]);
});

it.each([
  ["nobody else is in use", (app: ReturnType<typeof setup>) => app.setOthersInUse("one", false)],
  ["the server has not answered", () => undefined],
  [
    "only another environment has someone in use",
    (app: ReturnType<typeof setup>) => app.setOthersInUse("two", true),
  ],
])("still presents a completion when %s", async (_name, arrange) => {
  await using app = setup();
  app.start();
  arrange(app);
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
});

it("presents a completion again once the server says the other client left", async () => {
  await using app = setup();
  app.start();
  app.setOthersInUse("one", true);
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  app.setOthersInUse("one", false);
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "t2", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completedShell("2026-09-13T07:00:09.000Z"));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
});

const disconnected = { status: "reconnecting", snapshot: Option.none() };
const runningShell = shell({ latestTurn: { turnId: "t1", state: "running", completedAt: null } });

it("mounts the presence subscription for a shell that is already live and never changes", async () => {
  await using app = setup();
  app.start();
  expect(state.presenceEvents).toEqual(["mount:one", "mount:two"]);
  app.setOthersInUse("one", true);
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  expect(TestNotification.sent).toEqual([]);
});

it("unmounts the presence subscription on disconnect and shows a completion until the new connection reports", async () => {
  await using app = setup();
  app.start();
  app.setOthersInUse("one", true);
  state.shells.set("one", runningShell);
  state.shells.set("one", disconnected);
  expect(state.presenceEvents).toEqual(["mount:one", "mount:two", "unmount:one"]);
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  expect(state.presenceEvents.at(-1)).toBe("mount:one");
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
});

it("ignores a frame older than the new mount, then holds back once a fresh frame says someone is in use", async () => {
  await using app = setup();
  app.start();
  app.setOthersInUse("one", true);
  state.shells.set("one", disconnected);
  state.shells.set("one", runningShell);
  registry.set(
    presenceAtom("one"),
    AsyncResult.waiting(AsyncResult.success({ othersInUse: true }, { timestamp: 1_000 })),
  );
  state.shells.set("one", completedShell("2026-09-13T07:00:01.000Z"));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
  app.setOthersInUse("one", true);
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "t2", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completedShell("2026-09-13T07:00:09.000Z"));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["会话已完成"]);
});

const withChild = (child: Record<string, unknown>) => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({
        ...thread,
        latestTurn: { turnId: "parent-turn", state: "running", completedAt: null },
      }),
      child,
    ],
  }),
});
const childThread = (completedAt: string | null, lineage: Record<string, unknown>) => ({
  ...toV2ThreadShell({
    ...thread,
    id: "child",
    title: "Child",
    latestTurn: {
      turnId: "child-turn",
      state: completedAt ? "completed" : "running",
      completedAt,
    },
  }),
  lineage,
});

it.each([
  [
    "a subagent",
    { rootThreadId: "thread", parentThreadId: "thread", relationshipToParent: "subagent" },
    new Set<string>(),
  ],
  [
    "a delegated task",
    { rootThreadId: "child", parentThreadId: null, relationshipToParent: null },
    new Set([
      threadKey({ environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("child") }),
    ]),
  ],
])(
  "does not announce %s finishing while its parent is still running",
  async (_name, lineage, underParent) => {
    await using app = setup();
    app.start();
    registry.set(noDelegatedAtom, underParent);
    state.shells.set("one", withChild(childThread(null, lineage)));
    state.shells.set("one", withChild(childThread("2026-09-13T07:00:01.000Z", lineage)));
    expect(TestNotification.sent).toEqual([]);
  },
);

it("announces nothing when a thread only gets a new title, while running, waiting, or done", async () => {
  await using app = setup();
  app.start();
  const titled = (title: string, overrides: Partial<typeof thread> = {}) =>
    shell({ title, ...overrides });
  state.shells.set("one", titled("Old"));
  state.shells.set("one", titled("New"));
  expect(TestNotification.sent).toEqual([]);
  state.shells.set("one", titled("New", { hasPendingApprovals: true }));
  state.shells.set("one", titled("Newer", { hasPendingApprovals: true }));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["等你批准"]);
  const done = { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" };
  state.shells.set("one", titled("Newer", { latestTurn: done }));
  state.shells.set("one", titled("Renamed", { latestTurn: done }));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["等你批准", "会话已完成"]);
});
