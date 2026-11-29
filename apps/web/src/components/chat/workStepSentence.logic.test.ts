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
  extra: {
    title?: string | null;
    driver?: string;
    nativeId?: string;
    completionWake?: "always";
    monitor?: boolean;
  } & Partial<Pick<WorkLogEntry, "toolLifecycleStatus">> = {},
): WorkLogEntry {
  const {
    title = null,
    driver = "claudeAgent",
    nativeId,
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
      title,
      input,
      nativeItemRef: { driver, nativeId: nativeId ?? `native-${counter}`, strength: "strong" },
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

describe("agent-given descriptions win over the rules, for Claude only", () => {
  it("uses a Claude command's description instead of the command text", () => {
    const described = command("pnpm test --filter web", { title: "跑网页端单测" });
    expect(agentGivenDescription(described)).toBe("跑网页端单测");
    expect(describe_(described)).toBe("跑网页端单测");
  });

  it("ignores Claude's placeholder title, and a title that is just the command", () => {
    expect(agentGivenDescription(command("ls", { title: "已运行命令" }))).toBeNull();
    expect(describe_(command("ls", { title: "命令" }))).toBe("跑了 ls");
    expect(describe_(command("ls -la", { title: "ls -la" }))).toBe("跑了 ls -la");
  });

  it("does not trust a Codex, ACP or Grok title, whatever it holds", () => {
    // Codex leaves the title empty and wakes the agent on every root command.
    const codex = command("git status", { driver: "codex", completionWake: "always" });
    expect(describe_(codex)).toBe("跑了 git status");
    // ACP and Grok fill the title with a placeholder, a terminal name, or the command itself.
    for (const title of ["Ran command", "Terminal", "git status", "Run `git status`"]) {
      const acp = command("git status", { driver: "acp", title, monitor: false });
      expect(agentGivenDescription(acp)).toBeNull();
      expect(describe_(acp)).toBe("跑了 git status");
      expect(describe_({ ...acp, toolLifecycleStatus: "inProgress" }, true)).toBe(
        "正在跑 git status",
      );
    }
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
    [{ input: { pattern: "foo", path: "src/web" } }, "failed", "没完成：在 web 中搜索 foo"],
    [{ input: { pattern: "foo" } }, "inProgress", "正在搜索 foo"],
    [{ input: { pattern: "foo" } }, "completed", "已搜索 foo"],
  ] as const)("writes %j as %s", (data, status, expected) => {
    expect(describe_(search(data, status), status === "inProgress")).toBe(expected);
  });
});

describe("summarizeTurnWork counts from the provider's background roster", () => {
  it("counts a Codex turn's ordinary commands as commands, whatever wake flag they carry", () => {
    const entries = [
      command("a", { driver: "codex", completionWake: "always" }),
      command("b", { driver: "codex", completionWake: "always" }),
      command("c", { driver: "codex", completionWake: "always", toolLifecycleStatus: "failed" }),
    ];
    expect(summarizeTurnWork(entries)).toBe("跑了 3 条命令");
  });

  it("counts a Claude background Bash from the roster, not from the command", () => {
    const background = command("pnpm dev", { nativeId: "toolu_bg" });
    const entries = [command("a"), command("b"), background];
    expect(summarizeTurnWork(entries, new Set(["toolu_bg"]))).toBe(
      "跑了 2 条命令、完成 1 个后台任务",
    );
    expect(summarizeTurnWork(entries)).toBe("跑了 3 条命令");
  });

  it("counts an ACP monitor from the roster, and ignores its monitor flag alone", () => {
    const monitor = command("tail -f log", { driver: "acp", monitor: true });
    const roster = new Set([(monitor.structuredPayload as { id: string }).id]);
    expect(summarizeTurnWork([monitor], roster)).toBe("完成 1 个后台任务");
    expect(summarizeTurnWork([monitor])).toBe("跑了 1 条命令");
  });

  it("leaves out a background task that is still running or failed, and zero parts", () => {
    const running = command("sleep 9", { nativeId: "r", toolLifecycleStatus: "inProgress" });
    expect(summarizeTurnWork([running], new Set(["r"]))).toBeNull();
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
