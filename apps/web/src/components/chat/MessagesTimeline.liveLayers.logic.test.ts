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
  status: "inProgress" | "completed",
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
        title: null,
        input: `run ${id}`,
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
        commandEntry("bg", "2026-01-01T00:00:04Z", "completed", { monitor: true }),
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
