import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import { orderStepsByStart, summarizeWorkStepGroup } from "./workStepGroups.logic";

const RUN = "turn-1" as never;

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

const assistant = (id: string, at: string) => ({
  id: `${id}-entry`,
  kind: "message" as const,
  createdAt: at,
  message: {
    id: id as never,
    role: "assistant" as const,
    text: "Here is what I found.",
    runId: RUN,
    createdAt: at,
    updatedAt: at,
    streaming: false,
  },
});

/** Codex: a command is `completed` with its exit code, so a failure is a nonzero code. */
function codexCommand(id: string, at: string, exitCode = 0) {
  return work(id, at, {
    label: "已运行命令",
    command: `run ${id}`,
    requestKind: "command",
    itemType: "command_execution",
    tone: "tool",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      type: "command_execution",
      id,
      title: null,
      input: `run ${id}`,
      exitCode,
      nativeItemRef: { driver: "codex", nativeId: `native-${id}`, strength: "strong" },
    },
  });
}

/** Claude and ACP set no exit code: the item's own status says `failed`. */
function statusCommand(
  id: string,
  at: string,
  status: "inProgress" | "completed" | "failed",
  driver: "claude" | "acp" = "claude",
) {
  return work(id, at, {
    label: "已运行命令",
    command: `run ${id}`,
    requestKind: "command",
    itemType: "command_execution",
    tone: "tool",
    toolLifecycleStatus: status,
    structuredPayload: {
      type: "command_execution",
      id,
      title: null,
      input: `run ${id}`,
      nativeItemRef: { driver, nativeId: `native-${id}`, strength: "strong" },
    },
  });
}

/** Claude's Read tool: a dynamic tool call carrying `file_path`. */
function readFile(id: string, at: string, path: string) {
  return work(id, at, {
    label: "Read",
    requestKind: "file-read",
    itemType: "dynamic_tool",
    tone: "tool",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      type: "dynamic_tool",
      id,
      toolName: "Read",
      title: "Read",
      input: { file_path: path },
    },
  });
}

/** A thought as the adapters project it: a bold sub-title line, then prose. */
function thought(id: string, at: string, detail: string) {
  return work(id, at, {
    label: "Thinking",
    itemType: "reasoning",
    tone: "thinking",
    toolLifecycleStatus: "completed",
    detail,
    structuredPayload: { type: "reasoning", id, text: detail },
  });
}

function work(id: string, at: string, entry: Record<string, unknown>) {
  return {
    id: `${id}-entry`,
    kind: "work" as const,
    createdAt: at,
    entry: { id, createdAt: at, runId: RUN, ...entry },
  };
}

const finishedWith = (entries: unknown[], expandedWorkGroupIds: ReadonlySet<string>) =>
  deriveMessagesTimelineRows({
    timelineEntries: entries as never,
    latestRun: {
      runId: RUN,
      status: "completed" as const,
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:31Z",
      turnEnded: true,
    },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    semanticWorkStream: true,
    expandedRunIds: new Set([RUN]),
    expandedWorkGroupIds,
  });

const finished = (entries: unknown[]) => {
  const collapsed = finishedWith(entries, new Set());
  const groupIds = collapsed.flatMap((row) => (row.kind === "work-toggle" ? [row.groupId] : []));
  return finishedWith(entries, new Set(groupIds));
};

const running = (entries: unknown[]) =>
  deriveMessagesTimelineRows({
    timelineEntries: entries as never,
    latestRun: {
      runId: RUN,
      status: "running" as const,
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
    },
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    semanticWorkStream: true,
  });

type Row = ReturnType<typeof finished>[number];
const toggles = (rows: Row[]) => rows.filter((row) => row.kind === "work-toggle");
const stepIds = (rows: Row[]) =>
  rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : []));

describe("consecutive action steps read as one group", () => {
  it("merges commands and reads into one group titled by kind and count", () => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      readFile("r1", "2026-01-01T00:00:03Z", "/repo/a.ts"),
      codexCommand("c2", "2026-01-01T00:00:04Z"),
      readFile("r2", "2026-01-01T00:00:05Z", "/repo/b.ts"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows)).toHaveLength(1);
    expect(toggles(rows)[0]).toMatchObject({
      hiddenCount: 4,
      summary: "运行了 2 条命令，读了 2 个文件",
      failedSteps: [],
    });
    expect(stepIds(rows)).toEqual(["c1", "r1", "c2", "r2"]);
  });
});

describe("thinking does not split a group", () => {
  it("keeps a thought sub-title between two commands inside the same group", () => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      thought("t1", "2026-01-01T00:00:03Z", "**Investigating the failing test**\nLooking at it."),
      codexCommand("c2", "2026-01-01T00:00:04Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows)).toHaveLength(1);
    expect(toggles(rows)[0]).toMatchObject({ hiddenCount: 3, summary: "运行了 2 条命令" });
    expect(stepIds(rows)).toEqual(["c1", "t1", "c2"]);
  });

  it("drops a thought with no body instead of giving it a row", () => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      thought("empty", "2026-01-01T00:00:03Z", ""),
      codexCommand("c2", "2026-01-01T00:00:04Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows)).toHaveLength(1);
    expect(stepIds(rows)).toEqual(["c1", "c2"]);
  });
});

describe("a message for the user splits groups", () => {
  it("starts a new group after the assistant's own text", () => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      codexCommand("c2", "2026-01-01T00:00:03Z"),
      assistant("note", "2026-01-01T00:00:10Z"),
      codexCommand("c3", "2026-01-01T00:00:20Z"),
      codexCommand("c4", "2026-01-01T00:00:21Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows).map((row) => row.groupId)).toEqual([
      "work-group:c1-entry",
      "work-group:c3-entry",
    ]);
    const shape = rows.flatMap((row) =>
      row.kind === "message"
        ? [row.message.id as string]
        : row.kind === "work-toggle"
          ? [`group:${row.hiddenCount}`]
          : [],
    );
    expect(shape).toEqual(["user-1", "group:2", "note", "group:2", "final"]);
  });
});

describe("a failed step stays in its group and is counted", () => {
  it.each([
    ["Codex nonzero exit code", () => codexCommand("bad", "2026-01-01T00:00:03Z", 1)],
    ["Claude failed status", () => statusCommand("bad", "2026-01-01T00:00:03Z", "failed")],
    ["ACP failed status", () => statusCommand("bad", "2026-01-01T00:00:03Z", "failed", "acp")],
  ])("titles the group and exposes the step (%s)", (_name, makeFailure) => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      makeFailure(),
      codexCommand("c2", "2026-01-01T00:00:04Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows)).toHaveLength(1);
    expect(toggles(rows)[0]).toMatchObject({
      hiddenCount: 3,
      summary: "运行了 3 条命令，1 条失败",
      failedSteps: [{ id: "bad" }],
    });
    expect(stepIds(rows)).toEqual(["c1", "bad", "c2"]);
  });

  it("keeps one in-place row across a failed step while the turn is folded", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry,
        assistant("note", "2026-01-01T00:00:01Z"),
        codexCommand("c1", "2026-01-01T00:00:02Z"),
        statusCommand("bad", "2026-01-01T00:00:03Z", "failed"),
        codexCommand("c2", "2026-01-01T00:00:04Z"),
        assistant("final", "2026-01-01T00:01:30Z"),
      ] as never,
      latestRun: {
        runId: RUN,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:01:31Z",
        turnEnded: true,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      semanticWorkStream: true,
    });
    const folds = rows.filter((row) => row.kind === "turn-fold");
    expect(folds.map((row) => row.label)).toEqual([
      "工作了 1 分 31 秒",
      "运行了 3 条命令，1 条失败",
    ]);
    expect(stepIds(rows)).toEqual(["bad"]);
  });

  it("counts the failure in the title in every tool-visibility mode", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry,
        codexCommand("c1", "2026-01-01T00:00:02Z"),
        statusCommand("bad", "2026-01-01T00:00:03Z", "failed"),
        codexCommand("c2", "2026-01-01T00:00:04Z"),
        assistant("final", "2026-01-01T00:01:30Z"),
      ] as never,
      latestRun: {
        runId: RUN,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:01:31Z",
        turnEnded: true,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      semanticWorkStream: false,
      expandedRunIds: new Set([RUN]),
    });
    expect(toggles(rows)).toHaveLength(1);
    expect(toggles(rows)[0]).toMatchObject({
      summary: "运行了 3 条命令，1 条失败",
      failedSteps: [{ id: "bad" }],
    });
  });

  it("leaves a clean group without a failure count", () => {
    const rows = finished([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      codexCommand("c2", "2026-01-01T00:00:03Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(toggles(rows)[0]).toMatchObject({ summary: "运行了 2 条命令", failedSteps: [] });
  });
});

describe("a running group takes new steps without being rebuilt", () => {
  it("keeps the group key and the live row id while steps append", () => {
    const base = [
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      codexCommand("c2", "2026-01-01T00:00:03Z"),
      statusCommand("c3", "2026-01-01T00:00:04Z", "inProgress"),
    ];
    const before = running(base).find((row) => row.kind === "work-live");
    const after = running([
      ...base,
      statusCommand("c4", "2026-01-01T00:00:05Z", "inProgress"),
    ]).find((row) => row.kind === "work-live");
    expect(before).toMatchObject({ groupId: "work-group:c1-entry", groupedEntries: [{}, {}, {}] });
    expect(after).toMatchObject({
      groupId: "work-group:c1-entry",
      id: before?.id,
      groupedEntries: [{}, {}, {}, {}],
    });
  });

  it("lets a failure in the middle stay in the live group", () => {
    const rows = running([
      userEntry,
      codexCommand("c1", "2026-01-01T00:00:02Z"),
      statusCommand("bad", "2026-01-01T00:00:03Z", "failed"),
      statusCommand("c3", "2026-01-01T00:00:04Z", "inProgress"),
    ]);
    const live = rows.find((row) => row.kind === "work-live");
    expect(live).toMatchObject({
      groupId: "work-group:c1-entry",
      failedSteps: [{ id: "bad" }],
    });
    expect(live?.kind === "work-live" ? live.groupedEntries.map((entry) => entry.id) : []).toEqual([
      "c1",
      "bad",
      "c3",
    ]);
  });
});

describe("parallel steps are ordered by when they started", () => {
  it("lists a step that started earlier first although it finished later", () => {
    const rows = finished([
      userEntry,
      // The timeline lists by arrival; c2 started after c1 but finished first.
      codexCommand("c2", "2026-01-01T00:00:05Z"),
      codexCommand("c1", "2026-01-01T00:00:03Z"),
      codexCommand("c3", "2026-01-01T00:00:05Z"),
      assistant("final", "2026-01-01T00:01:30Z"),
    ]);
    expect(stepIds(rows)).toEqual(["c1", "c2", "c3"]);
  });

  it("keeps the original order for equal starts and unreadable times", () => {
    const steps = [
      { id: "a", createdAt: "2026-01-01T00:00:05Z" },
      { id: "b", createdAt: "not a time" },
      { id: "c", createdAt: "2026-01-01T00:00:05Z" },
    ];
    expect(orderStepsByStart(steps).map((step) => step.id)).toEqual(["a", "b", "c"]);
  });
});

describe("the group title when a step fails", () => {
  it("does not repeat a failure the summary already states", () => {
    const failed = codexCommand("bad", "2026-01-01T00:00:03Z", 2).entry;
    const { title, failedSteps } = summarizeWorkStepGroup([failed as never]);
    expect(title).toBe("运行了 1 条命令，1 条失败");
    expect(failedSteps).toHaveLength(1);
  });
});
