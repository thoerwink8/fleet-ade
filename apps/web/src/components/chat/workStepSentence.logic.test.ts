import { describe, expect, it } from "vite-plus/test";

import type { WorkLogEntry } from "../../session-logic";
import {
  agentGivenDescription,
  describeWorkStep,
  formatCoarseElapsed,
  summarizeTurnWork,
} from "./workStepSentence.logic";

let counter = 0;
function entry(overrides: Partial<WorkLogEntry> & Record<string, unknown>): WorkLogEntry {
  counter += 1;
  return {
    id: `entry-${counter}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Tool",
    tone: "tool",
    toolLifecycleStatus: "completed",
    ...overrides,
  } as WorkLogEntry;
}

function command(
  input: string,
  extra: { title?: string | null; monitor?: boolean; completionWake?: "always" } & Partial<
    Pick<WorkLogEntry, "toolLifecycleStatus">
  > = {},
): WorkLogEntry {
  const { title = null, monitor, completionWake, ...rest } = extra;
  return entry({
    itemType: "command_execution",
    command: input,
    rawCommand: input,
    structuredPayload: {
      type: "command_execution",
      title,
      input,
      ...(monitor === undefined ? {} : { monitor }),
      ...(completionWake === undefined ? {} : { completionWake }),
    } as never,
    ...rest,
  });
}

const describe_ = (e: WorkLogEntry, active = false) =>
  describeWorkStep(e, { active, fallbackLabel: "兜底" });

describe("describeWorkStep, one rule per tool kind", () => {
  it("writes a command as what was run, in the tense of its state", () => {
    expect(describe_(command("pnpm test"))).toBe("跑了 pnpm test");
    expect(describe_(command("pnpm test", { toolLifecycleStatus: "inProgress" }), true)).toBe(
      "正在跑 pnpm test",
    );
    expect(describe_(command("pnpm test", { toolLifecycleStatus: "failed" }))).toBe(
      "跑失败了 pnpm test",
    );
  });

  it("counts files for a read and names the file when there is one", () => {
    const one = entry({
      itemType: "dynamic_tool",
      requestKind: "file-read",
      changedFiles: ["src/a/foo.ts"],
    });
    expect(describe_(one)).toBe("读了 foo.ts");
    const three = entry({
      requestKind: "file-read",
      changedFiles: ["a.ts", "b.ts", "c.ts"],
    });
    expect(describe_(three)).toBe("读了 3 个文件");
    expect(describe_({ ...three, toolLifecycleStatus: "inProgress" }, true)).toBe(
      "正在读 3 个文件",
    );
  });

  it("writes an edit as files changed", () => {
    const edit = entry({
      itemType: "file_change",
      changedFiles: ["src/x.ts", "src/y.ts"],
    });
    expect(describe_(edit)).toBe("改了 2 个文件");
    expect(describe_(entry({ itemType: "file_change", changedFiles: ["src/x.ts"] }))).toBe(
      "改了 x.ts",
    );
    expect(
      describe_(
        entry({
          itemType: "file_change",
          changedFiles: ["src/x.ts"],
          toolLifecycleStatus: "inProgress",
        }),
        true,
      ),
    ).toBe("正在改 x.ts");
  });

  it("writes a web search with its first query", () => {
    const search = entry({
      itemType: "web_search",
      structuredPayload: { type: "web_search", title: null, patterns: ["vite plus"] } as never,
    });
    expect(describe_(search)).toBe("搜索了网页：vite plus");
  });

  it("writes a one-sentence summary for thinking, and falls back by tense", () => {
    const thought = entry({
      itemType: "reasoning",
      tone: "thinking",
      detail: "**Checking the failing test**\n\nLong body that is not shown.",
    });
    expect(describe_(thought)).toBe("Checking the failing test");
    expect(describe_(entry({ itemType: "reasoning", tone: "thinking" }))).toBe("已思考");
    expect(
      describe_(
        entry({ itemType: "reasoning", tone: "thinking", toolLifecycleStatus: "inProgress" }),
        true,
      ),
    ).toBe("正在思考");
  });

  it("uses the supplied fallback for a tool no rule covers", () => {
    expect(describe_(entry({ itemType: "dynamic_tool" }))).toBe("兜底");
  });
});

describe("agent-given descriptions win over the rules", () => {
  it("uses a command's description instead of the command text", () => {
    const described = command("pnpm test --filter web", { title: "跑网页端单测" });
    expect(agentGivenDescription(described)).toBe("跑网页端单测");
    expect(describe_(described)).toBe("跑网页端单测");
  });

  it("ignores the generic placeholder title a command gets when no description came", () => {
    expect(agentGivenDescription(command("ls", { title: "已运行命令" }))).toBeNull();
    expect(describe_(command("ls", { title: "命令" }))).toBe("跑了 ls");
  });

  it("uses a tool input's description and marks a failed step", () => {
    const tool = entry({
      itemType: "dynamic_tool",
      toolLifecycleStatus: "failed",
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "Task",
        title: null,
        input: { description: "查一下构建配置" },
      } as never,
    });
    expect(describe_(tool)).toBe("查一下构建配置（失败）");
  });
});

describe("summarizeTurnWork", () => {
  it("counts commands and finished background tasks", () => {
    const entries = [
      command("a"),
      command("b"),
      command("c", { toolLifecycleStatus: "failed" }),
      command("tail -f log", { monitor: true }),
      command("sleep 9", { completionWake: "always" }),
      command("sleep 9", { completionWake: "always", toolLifecycleStatus: "inProgress" }),
      entry({ itemType: "file_change", changedFiles: ["x"] }),
    ];
    expect(summarizeTurnWork(entries)).toBe("跑了 3 条命令、完成 2 个后台任务");
  });

  it("drops the part that is zero, and returns null when neither ran", () => {
    expect(summarizeTurnWork([command("a")])).toBe("跑了 1 条命令");
    expect(summarizeTurnWork([command("w", { monitor: true })])).toBe("完成 1 个后台任务");
    expect(summarizeTurnWork([entry({ itemType: "file_change", changedFiles: ["x"] })])).toBeNull();
    expect(summarizeTurnWork([])).toBeNull();
  });
});

describe("formatCoarseElapsed", () => {
  const start = "2026-01-01T00:00:00.000Z";
  const at = (ms: number) => Date.parse(start) + ms;
  it("moves in whole minutes, never seconds", () => {
    expect(formatCoarseElapsed(start, at(0))).toBe("已用不到 1 分钟");
    expect(formatCoarseElapsed(start, at(59_999))).toBe("已用不到 1 分钟");
    expect(formatCoarseElapsed(start, at(60_000))).toBe("已用 1 分钟");
    expect(formatCoarseElapsed(start, at(14 * 60_000 + 59_000))).toBe("已用 14 分钟");
    expect(formatCoarseElapsed(start, at(60 * 60_000))).toBe("已用 1 小时");
    expect(formatCoarseElapsed(start, at(135 * 60_000))).toBe("已用 2 小时 15 分钟");
    expect(formatCoarseElapsed("nope", at(0))).toBe("");
  });
});
