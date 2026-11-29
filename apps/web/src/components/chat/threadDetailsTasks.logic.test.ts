import {
  CHILD_SUMMARY_IDLE_MS,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  BACKGROUND_WORK_COMPLETED_CAP,
  BACKGROUND_WORK_SCROLL_AFTER,
  BACKGROUND_WORK_SILENCE_AFTER_MS,
  backgroundWorkChildStatus,
  backgroundWorkCounts,
  backgroundWorkElapsedText,
  backgroundWorkHeading,
  backgroundWorkRepoOptions,
  filterBackgroundWorkByRepo,
  backgroundWorkRowsFromChildren,
  backgroundWorkRowsFromCommands,
  backgroundWorkRowsFromSubagents,
  backgroundWorkSecondLine,
  backgroundWorkSilenceMinutes,
  backgroundWorkRowStatusWord,
  backgroundWorkStatusWord,
  presentBackgroundWorkSection,
  type BackgroundWorkRowInput,
} from "./threadDetailsTasks.logic";

const NOW = Date.parse("2026-11-28T08:00:00.000Z");
const MINUTE = 60_000;

function at(ms: number): DateTime.Utc {
  return DateTime.makeUnsafe(ms);
}

function row(
  patch: Partial<BackgroundWorkRowInput> & Pick<BackgroundWorkRowInput, "id">,
): BackgroundWorkRowInput {
  return {
    source: "subagent",
    title: patch.id,
    agentName: null,
    statusLabel: null,
    status: "running",
    startedAt: null,
    completedAt: null,
    progress: null,
    lastOutputAtMs: null,
    errorReason: null,
    stop: null,
    childThreadId: null,
    repo: null,
    machine: null,
    grandchildCount: 0,
    ...patch,
  };
}

describe("background work silence", () => {
  it("says nothing at and below five minutes, then counts whole minutes", () => {
    expect(backgroundWorkSilenceMinutes(null, NOW)).toBeNull();
    expect(backgroundWorkSilenceMinutes(NOW - BACKGROUND_WORK_SILENCE_AFTER_MS, NOW)).toBeNull();
    expect(backgroundWorkSilenceMinutes(NOW - BACKGROUND_WORK_SILENCE_AFTER_MS - 1, NOW)).toBe(5);
    expect(backgroundWorkSilenceMinutes(NOW - 12 * MINUTE - 30_000, NOW)).toBe(12);
  });

  it("adds the silence note only when a last-output time exists", () => {
    const base = row({ id: "a", progress: "在改 login.ts" });
    expect(backgroundWorkSecondLine(base, NOW)).toEqual([{ text: "在改 login.ts", bad: false }]);
    expect(backgroundWorkSecondLine({ ...base, lastOutputAtMs: NOW - 8 * MINUTE }, NOW)).toEqual([
      { text: "在改 login.ts", bad: false },
      { text: " · ", bad: false },
      { text: "已 8 分钟无输出", bad: false },
    ]);
    expect(
      backgroundWorkSecondLine({ ...base, progress: null, lastOutputAtMs: NOW - MINUTE }, NOW),
    ).toBeNull();
  });
});

describe("background work error words", () => {
  it("marks only the error reason inside the progress sentence", () => {
    expect(
      backgroundWorkSecondLine(
        row({ id: "a", progress: "构建失败：找不到模块", errorReason: "找不到模块" }),
        NOW,
      ),
    ).toEqual([
      { text: "构建失败：", bad: false },
      { text: "找不到模块", bad: true },
    ]);
  });

  it("leaves the line unmarked when the reason is absent or not in the sentence", () => {
    expect(
      backgroundWorkSecondLine(row({ id: "a", progress: "在跑测试", errorReason: null }), NOW),
    ).toEqual([{ text: "在跑测试", bad: false }]);
    expect(
      backgroundWorkSecondLine(
        row({ id: "a", progress: "在跑测试", errorReason: "别的原因" }),
        NOW,
      ),
    ).toEqual([{ text: "在跑测试", bad: false }]);
  });
});

describe("background work status words", () => {
  it.each([
    ["running", "运行中", false],
    ["pending", "等空位", false],
    ["waiting", "等空位", false],
    ["needs_approval", "等你批准", false],
    ["needs_answer", "等你回答", false],
    ["completed", "已完成", false],
    ["failed", "出错了", true],
    ["cancelled", "已停止", false],
    ["interrupted", "已停止", false],
    ["mystery", "", false],
  ] as const)("reads %s as %s", (status, label, failed) => {
    expect(backgroundWorkStatusWord(status)).toEqual({ label, failed });
  });
});

describe("background work rows", () => {
  const subagent = {
    id: NodeId.make("node-1"),
    threadId: ThreadId.make("parent"),
    runId: "run-1",
    origin: "provider_native",
    nativeTaskRef: { strength: "strong", nativeId: "native-1" },
    title: "Subagent: 修登录",
    prompt: "修登录跳转",
    status: "running",
    progress: "在改 login.ts",
    result: null,
    startedAt: at(NOW - 10 * MINUTE),
    completedAt: null,
    updatedAt: at(NOW - MINUTE),
    childThreadId: ThreadId.make("child-1"),
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("provider"),
  } as unknown as OrchestrationV2Subagent;

  it("builds a stoppable Claude native subagent row without inventing a last-output time", () => {
    const [built] = backgroundWorkRowsFromSubagents([subagent]);
    expect(built).toMatchObject({
      id: "subagent:node-1",
      title: "修登录",
      agentName: "Claude",
      status: "running",
      progress: "在改 login.ts",
      lastOutputAtMs: null,
      errorReason: null,
      stop: { kind: "subagent", threadId: "parent", subagentId: "node-1" },
      childThreadId: "child-1",
    });
  });

  it("disables stopping for Codex native subagents and uses stopWorkflow for workflows", () => {
    const [codexNative] = backgroundWorkRowsFromSubagents([
      { ...subagent, driver: ProviderDriverKind.make("codex") },
    ]);
    expect(codexNative?.stop).toBeNull();

    const workflowAgent = {
      ...subagent,
      workflow: { name: "复审流", phases: [], agents: [] },
    } as unknown as OrchestrationV2Subagent;
    const [noPerm] = backgroundWorkRowsFromSubagents([workflowAgent], {
      canOperateWorkflow: false,
    });
    expect(noPerm?.stop).toBeNull();

    const [withPerm] = backgroundWorkRowsFromSubagents([workflowAgent], {
      canOperateWorkflow: true,
    });
    expect(withPerm?.stop).toEqual({
      kind: "workflow",
      threadId: "parent",
      subagentId: "node-1",
    });
  });

  it("keeps a failed subagent's result as the marked reason", () => {
    const [built] = backgroundWorkRowsFromSubagents([
      { ...subagent, status: "failed", result: "  找不到模块  " },
    ]);
    expect(built?.errorReason).toBe("找不到模块");
    expect(built?.status).toBe("failed");
    expect(built?.stop).toBeNull();
  });

  it("builds command rows with the session driver, no stop target, and no guessed output time", () => {
    const task = {
      taskId: "task-1",
      kind: "command",
      description: "pnpm check",
      status: "running",
      itemId: "item-1",
    } as OrchestrationV2PendingBackgroundTask;
    const [built] = backgroundWorkRowsFromCommands([task], "Claude");
    expect(built).toMatchObject({
      id: "command:task-1",
      source: "command",
      title: "pnpm check",
      agentName: "Claude",
      lastOutputAtMs: null,
      stop: null,
    });
  });

  it("skips a child session that already has a subagent row and maps 卡住 needsYou states", () => {
    const child = {
      threadId: ThreadId.make("child-1"),
      title: "修登录",
      phase: "在做",
      activity: "在改 login.ts",
    };
    const needsAnswer = {
      threadId: ThreadId.make("child-2"),
      title: "写测试",
      phase: "卡住",
      activity: "确认分支",
      needsYou: true,
      reason: "等你回答",
    };
    const rows = backgroundWorkRowsFromChildren([child, needsAnswer], new Set(["child-1"]));
    expect(rows.map((entry) => entry.id)).toEqual(["child:child-2"]);
    expect(rows[0]).toMatchObject({
      status: "needs_answer",
      lastOutputAtMs: null,
      agentName: null,
    });
  });

  it("maps unknown child phase to unknown without inventing a status word", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-3"),
          title: null,
          phase: "别的",
          activity: "",
        },
      ],
      new Set(),
    );
    expect(built).toMatchObject({ title: "后台任务", status: "unknown", progress: null });
  });

  it("maps a failed child to 出错了 instead of 等空位", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-failed"),
          title: "跑测试",
          phase: "卡住",
          activity: "失败",
          reason: "失败",
        },
      ],
      new Set(),
    );
    expect(built?.status).toBe("failed");
    expect(backgroundWorkRowStatusWord(built!).label).toBe("出错了");
  });

  it("maps every server phase and reason to a word from the vocabulary table", () => {
    const cases: ReadonlyArray<
      readonly [
        { phase: string; reason?: string; needsYou?: boolean; conclusion?: string | null },
        string,
        string,
      ]
    > = [
      [{ phase: "在做", reason: "在跑" }, "running", "运行中"],
      [{ phase: "在做", reason: "正在启动" }, "running", "运行中"],
      [{ phase: "在做", reason: "排队中" }, "waiting", "等空位"],
      [{ phase: "在做", reason: "在等你回答" }, "needs_answer", "等你回答"],
      [{ phase: "卡住", reason: "没动静" }, "running", "运行中"],
      [{ phase: "卡住", reason: "超时" }, "failed", "出错了"],
      [{ phase: "卡住", reason: "失败" }, "failed", "出错了"],
      [
        { phase: "卡住", reason: "等你批准：rm -rf dist", needsYou: true },
        "needs_approval",
        "等你批准",
      ],
      [{ phase: "卡住", reason: "等你批准改文件", needsYou: true }, "needs_approval", "等你批准"],
      [{ phase: "卡住", reason: "等你确认", needsYou: true }, "needs_answer", "等你回答"],
      [{ phase: "卡住", reason: "要重新登录", needsYou: true }, "needs_answer", "等你回答"],
      [{ phase: "卡住", reason: "执行环境连不上", needsYou: true }, "failed", "出错了"],
      [{ phase: "做完", reason: "已合并", conclusion: "已合并" }, "completed", "已完成"],
      [{ phase: "做完", reason: "没有 PR", conclusion: "没有 PR" }, "completed", "已完成"],
      [{ phase: "做完", reason: "已取消", conclusion: "已取消" }, "cancelled", "已停止"],
    ];
    for (const [input, status, word] of cases) {
      expect(backgroundWorkChildStatus(input), JSON.stringify(input)).toBe(status);
      expect(backgroundWorkRowStatusWord({ status, statusLabel: null }).label).toBe(word);
    }
  });

  it("keeps a silent child 运行中 and counts the silence from before it flipped", () => {
    const flippedAt = NOW - 2 * MINUTE;
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-silent"),
          title: "跑测试",
          phase: "卡住",
          activity: "在跑 pnpm test",
          reason: "没动静",
          updatedAt: new Date(flippedAt).toISOString(),
          createdAtMs: NOW - 30 * MINUTE,
        },
      ],
      new Set(),
    );
    expect(built?.status).toBe("running");
    const lastOutput = flippedAt - CHILD_SUMMARY_IDLE_MS;
    expect(built?.lastOutputAtMs).toBe(lastOutput);
    // Exactly at the five-minute threshold nothing is said; one more minute and it is.
    expect(backgroundWorkSecondLine(built!, lastOutput + 5 * MINUTE)).toEqual([
      { text: "在跑 pnpm test", bad: false },
    ]);
    expect(backgroundWorkSecondLine(built!, lastOutput + 6 * MINUTE)).toEqual([
      { text: "在跑 pnpm test", bad: false },
      { text: " · ", bad: false },
      { text: "已 6 分钟无输出", bad: false },
    ]);
  });

  it("fills start time, repo, computer, and delegation from the summary row", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-remote"),
          title: "修登录",
          phase: "做完",
          activity: "已合并",
          reason: "已合并",
          conclusion: "已合并",
          createdAtMs: NOW - 90 * MINUTE,
          updatedAt: new Date(NOW - 30 * MINUTE).toISOString(),
          repo: "fleet-ade",
          environmentLabel: "dev-a",
          grandchildCount: 2,
        },
      ],
      new Set(),
    );
    expect(built).toMatchObject({
      status: "completed",
      repo: "fleet-ade",
      machine: "dev-a",
      grandchildCount: 2,
    });
    expect(backgroundWorkElapsedText(built!, NOW)).toBe("1 小时");
    expect(
      backgroundWorkSecondLine(built!, NOW)
        ?.map((segment) => segment.text)
        .join(""),
    ).toBe("fleet-ade · dev-a · 已合并 · 它还派了 2 个");
  });

  it("never invents 空闲 or 等空位 for an unknown child phase", () => {
    expect(backgroundWorkChildStatus({ phase: "别的" })).toBe("unknown");
    const [withReason] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-unknown"),
          title: "跑测试",
          phase: "别的",
          activity: "",
          reason: "在跑",
        },
      ],
      new Set(),
    );
    expect(backgroundWorkRowStatusWord(withReason!).label).toBe("在跑");
    const [noReason] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("child-blank"),
          title: "跑测试",
          phase: "别的",
          activity: "",
        },
      ],
      new Set(),
    );
    const label = backgroundWorkRowStatusWord(noReason!).label;
    expect(label).not.toBe("空闲");
    expect(label).not.toBe("等空位");
  });
});

describe("background work section", () => {
  it("scrolls past six active rows and caps finished rows at the newest twenty", () => {
    expect(BACKGROUND_WORK_SCROLL_AFTER).toBe(6);
    const active = Array.from({ length: 7 }, (_, index) => row({ id: `a${index}` }));
    const finished = Array.from({ length: BACKGROUND_WORK_COMPLETED_CAP + 3 }, (_, index) =>
      row({
        id: `f${index}`,
        status: "completed",
        completedAt: new Date(NOW - index * MINUTE).toISOString(),
      }),
    );
    const section = presentBackgroundWorkSection([...finished].reverse().concat(active));
    expect(section.active).toHaveLength(7);
    expect(section.completed).toHaveLength(BACKGROUND_WORK_COMPLETED_CAP);
    expect(section.completed[0]?.id).toBe("f0");
    expect(section.completed.at(-1)?.id).toBe(`f${BACKGROUND_WORK_COMPLETED_CAP - 1}`);
    expect(section.droppedCompleted).toBe(3);
  });

  it("keeps failed rows uncollapsed outside completed", () => {
    const section = presentBackgroundWorkSection([
      row({ id: "ok" }),
      row({ id: "bad", status: "failed" }),
      row({ id: "done", status: "completed" }),
    ]);
    expect(section.active.map((entry) => entry.id)).toEqual(["ok"]);
    expect(section.failed.map((entry) => entry.id)).toEqual(["bad"]);
    expect(section.completed.map((entry) => entry.id)).toEqual(["done"]);
  });
});

describe("background work heading, counts, and repo filter", () => {
  it("counts only 运行中 and rows that need a person, never finished or queued ones", () => {
    const rows = [
      row({ id: "1", status: "running" }),
      row({ id: "2", status: "running" }),
      row({ id: "3", status: "waiting" }),
      row({ id: "4", status: "pending" }),
      row({ id: "5", status: "needs_approval" }),
      row({ id: "6", status: "needs_answer" }),
      row({ id: "7", status: "failed" }),
      row({ id: "8", status: "completed" }),
      row({ id: "9", status: "cancelled" }),
    ];
    const counts = backgroundWorkCounts(rows);
    expect(counts).toEqual({ running: 2, attention: 3 });
    expect(backgroundWorkHeading(counts)).toBe("2 运行中 · 3 等你处理");
    expect(backgroundWorkHeading(backgroundWorkCounts([]))).toBe("0 运行中 · 0 等你处理");
  });

  it("offers the repo filter only with two or more repos", () => {
    expect(backgroundWorkRepoOptions([])).toEqual([]);
    expect(backgroundWorkRepoOptions([row({ id: "a" }), row({ id: "b" })])).toEqual([]);
    expect(
      backgroundWorkRepoOptions([
        row({ id: "a", repo: "fleet-ade" }),
        row({ id: "b", repo: "fleet-ade" }),
      ]),
    ).toEqual([]);
    expect(
      backgroundWorkRepoOptions([
        row({ id: "a", repo: "web" }),
        row({ id: "b", repo: "api" }),
        row({ id: "c", repo: "web" }),
        row({ id: "d" }),
      ]),
    ).toEqual(["api", "web"]);
  });

  it("filters rows by repo and ignores a repo that is gone", () => {
    const rows = [row({ id: "a", repo: "web" }), row({ id: "b", repo: "api" }), row({ id: "c" })];
    const options = backgroundWorkRepoOptions(rows);
    expect(filterBackgroundWorkByRepo(rows, "api", options).map((r) => r.id)).toEqual(["b"]);
    expect(filterBackgroundWorkByRepo(rows, null, options)).toHaveLength(3);
    expect(filterBackgroundWorkByRepo(rows, "gone", options)).toHaveLength(3);
    expect(filterBackgroundWorkByRepo(rows, "api", [])).toHaveLength(3);
  });

  it("shows running time in whole minutes, never seconds", () => {
    const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();
    const started = new Date(NOW - 30_000).toISOString();
    const running = { completedAt: null, status: "running" };
    expect(backgroundWorkElapsedText({ ...running, startedAt: started }, NOW)).toBe("不到 1 分钟");
    expect(backgroundWorkElapsedText({ ...running, startedAt: at(59) }, NOW)).toBe("59 分钟");
    expect(
      backgroundWorkElapsedText({ ...running, status: "needs_answer", startedAt: at(125) }, NOW),
    ).toBe("2 小时 5 分钟");
    expect(backgroundWorkElapsedText({ ...running, startedAt: null }, NOW)).toBeNull();
    // A finished row without an end time shows nothing rather than a running clock.
    expect(
      backgroundWorkElapsedText({ ...running, status: "completed", startedAt: started }, NOW),
    ).toBeNull();
  });
});
