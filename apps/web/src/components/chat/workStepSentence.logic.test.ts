import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { WorkLogEntry } from "../../session-logic";
import {
  agentGivenDescription,
  backgroundStateOf,
  describeWorkStep,
  formatCoarseElapsed,
  summarizeTurnWork,
  type BackgroundWorkIndex,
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

/** A command item shaped like the named provider's adapter writes it. */
function command(
  input: string,
  extra: {
    title?: string | null;
    description?: string;
    driver?: string;
    nativeId?: string;
    runId?: string;
    completedAt?: string;
    completionWake?: "always";
    monitor?: boolean;
  } & Partial<Pick<WorkLogEntry, "toolLifecycleStatus">> = {},
): WorkLogEntry {
  const {
    title = null,
    description,
    driver = "claudeAgent",
    nativeId,
    runId = "run-1",
    completedAt,
    completionWake,
    monitor,
    ...rest
  } = extra;
  return entry({
    itemType: "command_execution",
    command: input,
    rawCommand: input,
    structuredPayload: {
      type: "command_execution",
      id: `item-${counter}`,
      runId,
      title,
      input,
      nativeItemRef: { driver, nativeId: nativeId ?? `native-${counter}`, strength: "strong" },
      completedAt: completedAt === undefined ? null : DateTime.makeUnsafe(completedAt),
      ...(description === undefined ? {} : { description }),
      ...(completionWake === undefined ? {} : { completionWake }),
      ...(monitor === undefined ? {} : { monitor }),
    } as never,
    ...rest,
  });
}

const describe_ = (e: WorkLogEntry, active = false) =>
  describeWorkStep(e, { active, fallbackLabel: "兜底" });

describe("describeWorkStep, one rule per tool kind", () => {
  it("writes a command as what was run, in the tense of its state", () => {
    expect(describe_(command("pnpm test"))).toBe("运行了 pnpm test");
    expect(describe_(command("pnpm test", { toolLifecycleStatus: "inProgress" }), true)).toBe(
      "正在运行 pnpm test",
    );
    expect(describe_(command("pnpm test", { toolLifecycleStatus: "failed" }))).toBe(
      "无法运行 pnpm test",
    );
  });

  it("counts files for a read and names the file when there is one", () => {
    const one = entry({ requestKind: "file-read", changedFiles: ["src/a/foo.ts"] });
    expect(describe_(one)).toBe("读了 foo.ts");
    const three = entry({ requestKind: "file-read", changedFiles: ["a.ts", "b.ts", "c.ts"] });
    expect(describe_(three)).toBe("读了 3 个文件");
    expect(describe_({ ...three, toolLifecycleStatus: "inProgress" }, true)).toBe(
      "正在读 3 个文件",
    );
    expect(describe_({ ...three, toolLifecycleStatus: "failed" })).toBe("无法读取 3 个文件");
  });

  it("writes an edit with the same verbs the group heading uses", () => {
    const edit = entry({ itemType: "file_change", changedFiles: ["src/x.ts", "src/y.ts"] });
    expect(describe_(edit)).toBe("修改了 2 个文件");
    expect(describe_(entry({ itemType: "file_change", changedFiles: ["src/x.ts"] }))).toBe(
      "修改了 x.ts",
    );
    const running = entry({
      itemType: "file_change",
      changedFiles: ["src/x.ts"],
      toolLifecycleStatus: "inProgress",
    });
    expect(describe_(running, true)).toBe("正在修改 x.ts");
    expect(describe_({ ...running, toolLifecycleStatus: "failed" })).toBe("无法修改 x.ts");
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

describe("agent-given descriptions come from the server's description field", () => {
  it("uses a Claude Bash description instead of the command text", () => {
    const described = command("sleep 3 && echo SUB_DONE_1", {
      description: "Sleep 3 seconds then echo SUB_DONE_1",
    });
    expect(agentGivenDescription(described)).toBe("Sleep 3 seconds then echo SUB_DONE_1");
    expect(describe_(described)).toBe("Sleep 3 seconds then echo SUB_DONE_1");
    expect(describe_({ ...described, toolLifecycleStatus: "failed" })).toBe(
      "无法完成：Sleep 3 seconds then echo SUB_DONE_1",
    );
  });

  it("never reads a command title as a description", () => {
    // Codex leaves the title empty and wakes the agent on every root command.
    const codex = command("git status", { driver: "codex", completionWake: "always" });
    expect(describe_(codex)).toBe("运行了 git status");
    // ACP and Grok fill the title with a placeholder, a terminal name, or the command itself.
    for (const driver of ["acpRegistry", "grok", "antigravity"]) {
      for (const title of ["Ran command", "Terminal", "git status", "Run `git status`"]) {
        const e = command("git status", { driver, title });
        expect(agentGivenDescription(e)).toBeNull();
        expect(describe_(e)).toBe("运行了 git status");
        expect(describe_({ ...e, toolLifecycleStatus: "inProgress" }, true)).toBe(
          "正在运行 git status",
        );
      }
    }
  });

  it("falls back to 「运行了一条命令」 when ACP has no command and the input is its tool name", () => {
    const e = command("Terminal", { driver: "acpRegistry", title: "Terminal" });
    expect(describe_(e)).toBe("运行了一条命令");
    expect(describe_({ ...e, toolLifecycleStatus: "failed" })).toBe("无法运行一条命令");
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
    expect(describe_(tool)).toBe("无法完成：查一下构建配置");
  });

  it.each(["Task", "Agent", "Monitor"])("takes the description of Claude's built-in %s", (name) => {
    const tool = entry({
      itemType: "dynamic_tool",
      structuredPayload: {
        type: "dynamic_tool",
        toolName: name,
        title: null,
        input: { description: "查一下构建配置" },
      } as never,
    });
    expect(agentGivenDescription(tool)).toBe("查一下构建配置");
  });

  it("ignores a description parameter on an MCP tool", () => {
    const tool = entry({
      itemType: "dynamic_tool",
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "mcp__tracker__create_issue",
        title: null,
        input: { description: "Steps to reproduce the crash on login" },
      } as never,
    });
    expect(agentGivenDescription(tool)).toBeNull();
    expect(describe_(tool)).toBe("兜底");
  });
});

describe("code search wording", () => {
  const search = (data: unknown, status: "inProgress" | "completed" | "failed") =>
    entry({
      itemType: "file_search",
      toolLifecycleStatus: status,
      toolData: data,
      structuredPayload: { type: "file_search", title: null } as never,
    });
  it.each([
    [{ input: { pattern: "foo", path: "src/web" } }, "inProgress", "正在 web 中搜索 foo"],
    [{ input: { pattern: "foo", path: "src/web" } }, "completed", "已在 web 中搜索 foo"],
    [{ input: { pattern: "foo", path: "src/web" } }, "failed", "无法在 web 中搜索 foo"],
    [{ input: { pattern: "foo" } }, "inProgress", "正在搜索 foo"],
    [{ input: { pattern: "foo" } }, "completed", "已搜索 foo"],
  ] as const)("writes %j as %s", (data, status, expected) => {
    expect(describe_(search(data, status), status === "inProgress")).toBe(expected);
  });
});

const index = (
  states: Record<string, "running" | "completed" | "ended"> = {},
  runEndedAt: Record<string, string> = {},
): BackgroundWorkIndex => ({
  states: new Map(Object.entries(states)),
  runEndedAt: new Map(Object.entries(runEndedAt).map(([id, at]) => [id, Date.parse(at)])),
});

describe("summarizeTurnWork counts background work from the same sources as the task area", () => {
  it("counts a Codex turn's ordinary commands as commands, whatever wake flag they carry", () => {
    const entries = [
      command("a", { driver: "codex", completionWake: "always" }),
      command("b", { driver: "codex", completionWake: "always" }),
      command("c", { driver: "codex", completionWake: "always", toolLifecycleStatus: "failed" }),
    ];
    expect(summarizeTurnWork(entries, index())).toBe("运行了 3 条命令");
  });

  it("does not call a Claude background Bash finished just because its start returned", () => {
    // run_in_background answers the tool call at once; the roster says the task still runs.
    const started = command("pnpm dev", { nativeId: "toolu_bg", toolLifecycleStatus: "completed" });
    const entries = [command("a"), command("b"), started];
    expect(summarizeTurnWork(entries, index({ toolu_bg: "running" }))).toBe(
      "运行了 2 条命令、1 个后台任务仍在运行",
    );
    expect(summarizeTurnWork(entries, index({ toolu_bg: "completed" }))).toBe(
      "运行了 2 条命令、完成 1 个后台任务",
    );
    expect(summarizeTurnWork(entries, index({ toolu_bg: "ended" }))).toBe(
      "运行了 2 条命令、1 个后台任务无法完成",
    );
  });

  it("counts an ACP or Grok monitor with an empty roster, from its own flag", () => {
    for (const driver of ["acpRegistry", "grok"]) {
      const monitor = command("tail -f log", { driver, monitor: true });
      expect(summarizeTurnWork([monitor], index())).toBe("完成 1 个后台任务");
      expect(summarizeTurnWork([{ ...monitor, toolLifecycleStatus: "inProgress" }], index())).toBe(
        "1 个后台任务仍在运行",
      );
    }
  });

  it("does not treat an edit that landed after the run ended as background work", () => {
    const edit = entry({
      itemType: "file_change",
      structuredPayload: {
        type: "file_change",
        id: "item-edit",
        runId: "run-1",
        completedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
      } as never,
    });
    const ended = index({}, { "run-1": "2026-01-01T00:01:00.000Z" });
    expect(backgroundStateOf(edit, ended)).toBeNull();
  });

  it("counts a step that finished after its own run ended as background work", () => {
    const late = command("npm run watch", {
      driver: "antigravity",
      runId: "run-1",
      completedAt: "2026-01-01T00:05:00.000Z",
    });
    const early = command("ls", { runId: "run-1", completedAt: "2026-01-01T00:00:30.000Z" });
    const ended = index({}, { "run-1": "2026-01-01T00:01:00.000Z" });
    expect(summarizeTurnWork([late, early], ended)).toBe("运行了 1 条命令、完成 1 个后台任务");
    expect(backgroundStateOf(early, ended)).toBeNull();
  });

  it("writes nothing when the turn ran no commands and no background work", () => {
    expect(summarizeTurnWork([entry({ itemType: "file_change", changedFiles: ["x"] })])).toBeNull();
    expect(summarizeTurnWork([])).toBeNull();
  });
});

describe("formatCoarseElapsed", () => {
  it("turns over exactly sixty seconds after a start that is not on a clock minute", () => {
    const start = "2026-01-01T12:00:00.500Z";
    const at = (ms: number) => Date.parse(start) + ms;
    expect(formatCoarseElapsed(start, at(59_999))).toBe("已用不到 1 分钟");
    expect(formatCoarseElapsed(start, at(60_000))).toBe("已用 1 分钟");
    expect(formatCoarseElapsed(start, at(119_999))).toBe("已用 1 分钟");
    expect(formatCoarseElapsed(start, at(120_000))).toBe("已用 2 分钟");
  });

  it("moves in whole minutes, never seconds", () => {
    const start = "2026-01-01T00:00:00.000Z";
    const at = (ms: number) => Date.parse(start) + ms;
    expect(formatCoarseElapsed(start, at(0))).toBe("已用不到 1 分钟");
    expect(formatCoarseElapsed(start, at(14 * 60_000 + 59_000))).toBe("已用 14 分钟");
    expect(formatCoarseElapsed(start, at(60 * 60_000))).toBe("已用 1 小时");
    expect(formatCoarseElapsed(start, at(135 * 60_000))).toBe("已用 2 小时 15 分钟");
    expect(formatCoarseElapsed("nope", at(0))).toBe("");
  });
});
