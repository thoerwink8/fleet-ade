import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows, withoutRunFoldKeys } from "./MessagesTimeline.logic";

const userEntry = {
  id: "user-entry",
  kind: "message" as const,
  createdAt: "2026-01-01T00:00:00Z",
  message: {
    id: "user-1" as never,
    role: "user" as const,
    text: "Build it",
    runId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    streaming: false,
  },
};

function commandEntry(
  id: string,
  at: string,
  status: "inProgress" | "completed" | "failed" | "declined" | "stopped",
  extra: Record<string, unknown> = {},
) {
  return {
    id: `${id}-entry`,
    kind: "work" as const,
    createdAt: at,
    entry: {
      id,
      createdAt: at,
      runId: "turn-1" as never,
      label: "已运行命令",
      command: `run ${id}`,
      requestKind: "command",
      itemType: "command_execution" as const,
      tone: "tool" as const,
      toolLifecycleStatus: status,
      structuredPayload: {
        type: "command_execution",
        id,
        title: null,
        input: `run ${id}`,
        nativeItemRef: { driver: "codex", nativeId: `native-${id}`, strength: "strong" },
        completionWake: "always",
        ...extra,
      } as never,
    },
  };
}

const run = {
  runId: "turn-1" as never,
  status: "running" as const,
  startedAt: "2026-01-01T00:00:00Z",
  completedAt: null,
};

describe("a finished turn folds to one sentence", () => {
  it("says how many commands ran and how many background tasks finished", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry,
        commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
        commandEntry("c2", "2026-01-01T00:00:03Z", "completed"),
        commandEntry("bg", "2026-01-01T00:00:04Z", "completed"),
        {
          id: "final-entry",
          kind: "message" as const,
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "final" as never,
            role: "assistant" as const,
            text: "完成",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:22Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      // Claude's roster says the background task is done; the roster, not the command, decides.
      backgroundWork: {
        states: new Map([["native-bg", "completed" as const]]),
        runEndedAt: new Map(),
      },
    });
    const fold = rows.find((row) => row.kind === "turn-fold");
    expect(fold).toMatchObject({
      kind: "turn-fold",
      label: "工作了 22 秒",
      summary: "运行了 2 条命令、完成 1 个后台任务",
    });
  });
});

describe("a running turn shows one status line", () => {
  it("lets the live activity row carry the time and leaves the timer row empty", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [userEntry, commandEntry("c1", "2026-01-01T00:00:05Z", "inProgress")],
      latestRun: run,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.kind)).toEqual(["message", "working", "work-live"]);
    expect(rows[1]).toMatchObject({ kind: "working", statusMerged: true });
    expect(rows[2]).toMatchObject({ kind: "work-live", active: true });
  });

  it("moves the status to the thinking row before any tool has run", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [userEntry],
      latestRun: run,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);
    expect(rows[1]).toMatchObject({ statusMerged: true });
    expect(rows[2]).toMatchObject({ kind: "thinking", createdAt: "2026-01-01T00:00:00Z" });
  });
});

describe("the one status line under failure, refusal and stop", () => {
  const statusLines = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
    rows.filter((row) => row.kind === "thinking" || row.kind === "work-live");
  it.each(["failed", "declined", "stopped"] as const)(
    "keeps a %s last step on its own row beside a single status line",
    (status) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          userEntry,
          commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
          commandEntry("c2", "2026-01-01T00:00:03Z", status),
        ],
        latestRun: run,
        isWorking: true,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        semanticWorkStream: true,
      });
      expect(statusLines(rows)).toHaveLength(1);
      // The step has a row of its own, never folded into a group or behind 「正在思考」.
      const own = rows.filter((row) => row.kind === "work" && row.groupedEntries[0]?.id === "c2");
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ groupedEntries: [{ id: "c2" }] });
      expect(rows.some((row) => row.kind === "work-toggle")).toBe(false);
      expect(rows.find((row) => row.kind === "thinking")).not.toHaveProperty("groupId");
    },
  );
});

const assistant = (id: string, at: string, text: string) => ({
  id: `${id}-entry`,
  kind: "message" as const,
  createdAt: at,
  message: {
    id: id as never,
    role: "assistant" as const,
    text,
    runId: "turn-1" as never,
    createdAt: at,
    updatedAt: at,
    streaming: false,
  },
});

const endedRun = {
  ...run,
  status: "completed" as const,
  completedAt: "2026-01-01T00:01:31Z",
  turnEnded: true,
};

const settled = (timelineEntries: ReturnType<typeof commandEntry>[] | unknown[], extra = {}) => ({
  timelineEntries: timelineEntries as never,
  latestRun: endedRun,
  isWorking: false,
  activeTurnStartedAt: null,
  turnDiffSummaries: [],
  supportsConversationRollback: false,
  semanticWorkStream: true,
  ...extra,
});

describe("the show-all stream folds a finished turn's steps, not its messages", () => {
  it("collapses fifty settled commands to one fold row, and keeps the final message", () => {
    const commands = Array.from({ length: 50 }, (_, index) =>
      commandEntry(
        `c${index}`,
        `2026-01-01T00:00:${String(index + 1).padStart(2, "0")}Z`,
        "completed",
      ),
    );
    const rows = deriveMessagesTimelineRows(
      settled([userEntry, ...commands, assistant("final", "2026-01-01T00:01:30Z", "完成")]),
    );
    expect(rows.map((row) => row.kind)).toEqual(["message", "turn-fold", "message"]);
    expect(rows[1]).toMatchObject({ summary: "运行了 50 条命令", expanded: false });
  });

  it("keeps the explanation the assistant wrote between two steps on a visible row", () => {
    const entries = [
      userEntry,
      commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
      assistant("note", "2026-01-01T00:00:10Z", "Now the second command."),
      commandEntry("c2", "2026-01-01T00:00:20Z", "completed"),
      assistant("final", "2026-01-01T00:01:30Z", "完成"),
    ];
    const rows = deriveMessagesTimelineRows(settled(entries));
    const visibleMessages = rows.flatMap((row) =>
      row.kind === "message" ? [row.message.id as string] : [],
    );
    expect(visibleMessages).toEqual(["user-1", "note", "final"]);
    expect(rows.some((row) => row.kind === "turn-fold")).toBe(true);
    expect(rows.some((row) => row.kind === "work")).toBe(false);
  });

  it("stays open when the user opened it, and when new steps or events arrive", () => {
    const entries = [
      userEntry,
      commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
      assistant("final", "2026-01-01T00:01:30Z", "完成"),
    ];
    const opened = new Set(["turn-1" as never]);
    const first = deriveMessagesTimelineRows(settled(entries, { expandedRunIds: opened }));
    expect(first.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: true });
    expect(first.some((row) => row.kind === "work")).toBe(true);
    const later = deriveMessagesTimelineRows(
      settled(
        [
          ...entries.slice(0, 2),
          commandEntry("c2", "2026-01-01T00:00:40Z", "completed"),
          entries[2],
        ],
        { expandedRunIds: opened },
      ),
    );
    expect(later.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: true });
    expect(later.find((row) => row.kind === "work-toggle")).toMatchObject({ hiddenCount: 2 });
  });

  it("closes after the user closes it, even when a step list was opened while the turn ran", () => {
    const entries = [
      userEntry,
      commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
      commandEntry("c2", "2026-01-01T00:00:03Z", "completed"),
      assistant("final", "2026-01-01T00:01:30Z", "完成"),
    ];
    const openedLive = { expandedWorkGroupIds: new Set(["work-group:c1-entry"]) };
    const open = deriveMessagesTimelineRows(
      settled(entries, { ...openedLive, expandedRunIds: new Set(["turn-1" as never]) }),
    );
    expect(open.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: true });
    const closed = deriveMessagesTimelineRows(
      settled(entries, { ...openedLive, expandedRunIds: new Set() }),
    );
    expect(closed.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: false });
    const reopened = deriveMessagesTimelineRows(
      settled(entries, { ...openedLive, expandedRunIds: new Set(["turn-1" as never]) }),
    );
    expect(reopened.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: true });
  });

  it("tags the live step-list rows with their run so opening them can carry to the fold", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [userEntry, commandEntry("c1", "2026-01-01T00:00:05Z", "inProgress")],
      latestRun: run,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({ runId: "turn-1" });
  });

  it.each(["failed", "declined", "stopped"] as const)(
    "keeps a %s step on its own row after the turn ends while the others fold",
    (status) => {
      const rows = deriveMessagesTimelineRows(
        settled([
          userEntry,
          commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
          commandEntry("bad", "2026-01-01T00:00:03Z", status),
          commandEntry("c2", "2026-01-01T00:00:04Z", "completed"),
          assistant("final", "2026-01-01T00:01:30Z", "完成"),
        ]),
      );
      const stepRows = rows.flatMap((row) =>
        row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
      );
      expect(stepRows).toEqual(["bad"]);
      expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({ expanded: false });
    },
  );

  it("folds the steps between messages where they are, each with its own sentence", () => {
    const rows = deriveMessagesTimelineRows(
      settled([
        userEntry,
        commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
        assistant("note", "2026-01-01T00:00:10Z", "Now the second part."),
        commandEntry("c2", "2026-01-01T00:00:20Z", "completed"),
        commandEntry("c3", "2026-01-01T00:00:21Z", "completed"),
        assistant("final", "2026-01-01T00:01:30Z", "完成"),
      ]),
    );
    const shape = rows.flatMap((row) =>
      row.kind === "message"
        ? [row.message.id as string]
        : row.kind === "turn-fold"
          ? [`fold:${row.inPlace === true ? "in-place" : "top"}:${row.summary ?? row.label}`]
          : [],
    );
    expect(shape).toEqual([
      "user-1",
      "fold:top:运行了 3 条命令",
      "note",
      "fold:in-place:运行了 2 条命令",
      "final",
    ]);
  });

  it("shows the steps instead of the in-place rows once the fold is open", () => {
    const rows = deriveMessagesTimelineRows(
      settled(
        [
          userEntry,
          commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
          assistant("note", "2026-01-01T00:00:10Z", "Now the second part."),
          commandEntry("c2", "2026-01-01T00:00:20Z", "completed"),
          assistant("final", "2026-01-01T00:01:30Z", "完成"),
        ],
        { expandedRunIds: new Set(["turn-1" as never]) },
      ),
    );
    expect(rows.some((row) => row.kind === "turn-fold" && row.inPlace === true)).toBe(false);
    expect(rows.filter((row) => row.kind === "work")).toHaveLength(2);
  });

  it("names reads and commands of a stretch in its in-place row", () => {
    const readEntry = (id: string, at: string, path: string) => ({
      id: `${id}-entry`,
      kind: "work" as const,
      createdAt: at,
      entry: {
        id,
        createdAt: at,
        runId: "turn-1" as never,
        label: "Read",
        requestKind: "file-read",
        itemType: "dynamic_tool" as const,
        tone: "tool" as const,
        toolLifecycleStatus: "completed" as const,
        structuredPayload: {
          type: "dynamic_tool",
          id,
          toolName: "Read",
          title: "Read",
          input: { file_path: path },
        } as never,
      },
    });
    const rows = deriveMessagesTimelineRows(
      settled([
        userEntry,
        commandEntry("c1", "2026-01-01T00:00:02Z", "completed"),
        assistant("note", "2026-01-01T00:00:10Z", "Now the second part."),
        readEntry("r1", "2026-01-01T00:00:12Z", "/repo/a.ts"),
        readEntry("r2", "2026-01-01T00:00:13Z", "/repo/b.ts"),
        commandEntry("c2", "2026-01-01T00:00:20Z", "completed"),
        commandEntry("c3", "2026-01-01T00:00:21Z", "completed"),
        assistant("final", "2026-01-01T00:01:30Z", "完成"),
      ]),
    );
    const inPlace = rows.find((row) => row.kind === "turn-fold" && row.inPlace === true);
    expect(inPlace).toMatchObject({ label: "读了 2 个文件，运行了 2 条命令" });
  });
});

describe("a step list opened after a steer carries to that steer's fold", () => {
  const prompt = {
    ...userEntry,
    message: { ...userEntry.message, inputIntent: "turn_start" as const },
  };
  const steer = {
    id: "steer-entry",
    kind: "message" as const,
    createdAt: "2026-01-01T00:00:10Z",
    message: {
      id: "steer" as never,
      role: "user" as const,
      text: "Also run b",
      runId: "turn-1" as never,
      inputIntent: "steer" as const,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    },
  };
  const steerKey = "turn-1:steer:steer-entry";

  it("tags the live row with the steer segment's key, and that key opens the settled fold", () => {
    const live = deriveMessagesTimelineRows({
      timelineEntries: [
        prompt,
        commandEntry("a", "2026-01-01T00:00:02Z", "completed"),
        steer,
        commandEntry("b", "2026-01-01T00:00:12Z", "inProgress"),
      ] as never,
      latestRun: run,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      semanticWorkStream: true,
    });
    const liveRow = live.find((row) => row.kind === "work-live");
    expect(liveRow).toMatchObject({ runId: steerKey });

    // What the user's click on that row opened, the run's own key untouched.
    const opened = new Set(liveRow?.kind === "work-live" && liveRow.runId ? [liveRow.runId] : []);
    const rows = deriveMessagesTimelineRows(
      settled(
        [
          prompt,
          commandEntry("a", "2026-01-01T00:00:02Z", "completed"),
          steer,
          commandEntry("b", "2026-01-01T00:00:12Z", "completed"),
          assistant("final", "2026-01-01T00:01:30Z", "完成"),
        ],
        { expandedRunIds: opened },
      ),
    );
    const folds = rows.filter((row) => row.kind === "turn-fold");
    expect(folds.map((row) => [row.runId, row.expanded])).toEqual([
      ["turn-1", false],
      [steerKey, true],
    ]);
    const steps = rows.flatMap((row) =>
      row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
    );
    expect(steps).toEqual(["b"]);
  });

  it("closes the previous turn's steer folds when a new turn starts", () => {
    const expanded = new Set(
      ["turn-1", steerKey, "turn-1:steer:later", "turn-10", "turn-2"].map((key) => key as never),
    );
    expect([...withoutRunFoldKeys(expanded, "turn-1" as never)]).toEqual(["turn-10", "turn-2"]);
    const untouched = new Set(["turn-2" as never]);
    expect(withoutRunFoldKeys(untouched, "turn-1" as never)).toBe(untouched);
  });
});

describe("which rows carry a steer segment's fold key", () => {
  const prompt = {
    ...userEntry,
    message: { ...userEntry.message, inputIntent: "turn_start" as const },
  };
  const steer = {
    id: "s1-entry",
    kind: "message" as const,
    createdAt: "2026-01-01T00:00:10Z",
    message: {
      id: "s1" as never,
      role: "user" as const,
      text: "Also run x",
      runId: "turn-1" as never,
      inputIntent: "steer" as const,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    },
  };
  const steerKey = "turn-1:steer:s1-entry";
  const live = (entries: unknown[], extra = {}) =>
    deriveMessagesTimelineRows({
      timelineEntries: entries as never,
      latestRun: run,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      ...extra,
    });

  it("tags a running step above a later message with the steer segment's key", () => {
    // The message after the step ends the live tail, so the step's own group carries the row.
    const rows = live(
      [
        prompt,
        commandEntry("a", "2026-01-01T00:00:02Z", "completed"),
        steer,
        commandEntry("x", "2026-01-01T00:00:12Z", "inProgress"),
        assistant("note", "2026-01-01T00:00:14Z", "Still running x."),
      ],
      { semanticWorkStream: true },
    );
    const liveRows = rows.filter((row) => row.kind === "work-live");
    expect(liveRows).toHaveLength(1);
    expect(liveRows[0]).toMatchObject({ id: "work-live:x-entry", runId: steerKey });
  });

  it("tags the status line over a failed last step with the steer segment's key", () => {
    const rows = live([
      prompt,
      commandEntry("a", "2026-01-01T00:00:02Z", "completed"),
      steer,
      commandEntry("x", "2026-01-01T00:00:12Z", "completed"),
      commandEntry("y", "2026-01-01T00:00:13Z", "failed"),
    ]);
    const status = rows.find((row) => row.kind === "thinking");
    expect(status).toMatchObject({ groupId: "work-group:x-entry", runId: steerKey });
  });

  it.each([true, false])(
    "keeps the reply's meta row below a step group after a steer (show-all %s)",
    (semanticWorkStream) => {
      const rows = deriveMessagesTimelineRows(
        settled(
          [
            prompt,
            commandEntry("a", "2026-01-01T00:00:02Z", "completed"),
            steer,
            commandEntry("x", "2026-01-01T00:00:12Z", "completed"),
            assistant("final", "2026-01-01T00:01:30Z", "完成"),
            commandEntry("c1", "2026-01-01T00:01:31Z", "completed"),
            commandEntry("c2", "2026-01-01T00:01:32Z", "completed"),
          ],
          {
            semanticWorkStream,
            expandedRunIds: new Set(["turn-1", steerKey].map((key) => key as never)),
          },
        ),
      );
      const shape = rows.flatMap((row) =>
        row.kind === "message" && row.message.id === ("final" as never)
          ? [`final meta=${row.showAssistantMeta === true}`]
          : row.kind === "work-toggle"
            ? [`work-toggle:${row.runId}`]
            : row.kind === "assistant-meta"
              ? ["assistant-meta"]
              : [],
      );
      expect(shape).toEqual(["final meta=false", "work-toggle:turn-1", "assistant-meta"]);
    },
  );
});

describe("an in-place row anchors on a row that survives opening it", () => {
  it("skips an image row above it, which is renamed once the fold opens", () => {
    const image = {
      ...commandEntry("img", "2026-01-01T00:00:04Z", "completed"),
    };
    image.entry = { ...image.entry, viewedImagePath: "/repo/docs/shot-a.png" } as never;
    const entries = [
      userEntry,
      commandEntry("a1", "2026-01-01T00:00:02Z", "completed"),
      commandEntry("a2", "2026-01-01T00:00:03Z", "completed"),
      image,
      commandEntry("b1", "2026-01-01T00:00:05Z", "completed"),
      commandEntry("b2", "2026-01-01T00:00:06Z", "completed"),
      assistant("final", "2026-01-01T00:01:30Z", "完成"),
    ];
    const collapsed = deriveMessagesTimelineRows(settled(entries));
    const inPlace = collapsed.find((row) => row.kind === "turn-fold" && row.inPlace === true);
    expect(inPlace).toBeDefined();
    const anchorRowId = inPlace?.kind === "turn-fold" ? inPlace.anchorRowId : undefined;
    expect(anchorRowId).toBeDefined();
    const opened = deriveMessagesTimelineRows(
      settled(entries, { expandedRunIds: new Set(["turn-1" as never]) }),
    );
    expect(opened.map((row) => row.id)).toContain(anchorRowId);
  });
});
