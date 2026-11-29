import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";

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
      backgroundTaskIds: new Set(["native-bg"]),
    });
    const fold = rows.find((row) => row.kind === "turn-fold");
    expect(fold).toMatchObject({
      kind: "turn-fold",
      label: "工作了 22 秒",
      summary: "跑了 2 条命令、完成 1 个后台任务",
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
      // The step is still reachable: its own row, or the group that marks the failure, never
      // folded away behind a status line that only says 「正在思考」.
      expect(
        rows.some(
          (row) =>
            (row.kind === "work" || row.kind === "work-toggle") &&
            ("groupedEntries" in row ? row.groupedEntries.some((e) => e.id === "c2") : true),
        ),
      ).toBe(true);
      expect(rows.find((row) => row.kind === "thinking")).not.toHaveProperty("groupId");
    },
  );
});

describe("the show-all stream folds a finished turn too", () => {
  it("collapses fifty settled commands to one fold row, and keeps the final message", () => {
    const commands = Array.from({ length: 50 }, (_, index) =>
      commandEntry(
        `c${index}`,
        `2026-01-01T00:00:${String(index + 1).padStart(2, "0")}Z`,
        "completed",
      ),
    );
    const final = {
      id: "final-entry",
      kind: "message" as const,
      createdAt: "2026-01-01T00:01:30Z",
      message: {
        id: "final" as never,
        role: "assistant" as const,
        text: "完成",
        runId: "turn-1" as never,
        createdAt: "2026-01-01T00:01:30Z",
        updatedAt: "2026-01-01T00:01:31Z",
        streaming: false,
      },
    };
    const input = {
      timelineEntries: [userEntry, ...commands, final],
      latestRun: {
        ...run,
        status: "completed" as const,
        completedAt: "2026-01-01T00:01:31Z",
        turnEnded: true,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      semanticWorkStream: true,
    };
    const rows = deriveMessagesTimelineRows(input);
    expect(rows.map((row) => row.kind)).toEqual(["message", "turn-fold", "message"]);
    expect(rows[1]).toMatchObject({ summary: "跑了 50 条命令", expanded: false });
  });
});
