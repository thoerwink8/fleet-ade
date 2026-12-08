import {
  CHILD_SUMMARY_IDLE_MS,
  EnvironmentId,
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
  backgroundWorkRepoLabel,
  backgroundWorkRepoOptions,
  filterBackgroundWorkByRepo,
  backgroundWorkRowsFromChildren,
  backgroundWorkRowsFromCommands,
  backgroundWorkRowsFromSubagents,
  backgroundWorkSecondLine,
  backgroundWorkSecondLineFor,
  backgroundWorkShown,
  backgroundWorkTimelineTarget,
  applyChildSummaries,
  backgroundWorkSilenceMinutes,
  backgroundWorkRowStatusWord,
  backgroundWorkStatusWord,
  backgroundWorkStopState,
  presentBackgroundWorkSection,
  STOP_NEEDS_WRITE_REASON,
  type BackgroundWorkRowInput,
  isNarrowTaskSection,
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
    timelineRowId: null,
    repo: null,
    machine: null,
    grandchildCount: 0,
    needsYou: false,
    summaryThreadId: null,
    ...patch,
  };
}
describe("background work section presence", () => {
  it("hides the section with no rows and shows it once any row exists", () => {
    expect(backgroundWorkShown([])).toBe(false);
    expect(backgroundWorkShown([row({ id: "one" })])).toBe(true);
    expect(backgroundWorkShown([row({ id: "done", status: "completed" })])).toBe(true);
    expect(backgroundWorkShown([row({ id: "bad", status: "failed" })])).toBe(true);
  });

  it("points a subagent row at its timeline row and the others at nothing", () => {
    expect(backgroundWorkTimelineTarget(row({ id: "one", timelineRowId: "item-1" }))).toBe(
      "item-1",
    );
    expect(backgroundWorkTimelineTarget(row({ id: "one" }))).toBeNull();
  });
});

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

describe("background work stop control", () => {
  const stop = {
    kind: "thread" as const,
    threadId: ThreadId.make("child"),
    environmentId: null,
  };

  it.each([
    ["a live row with write permission", { status: "running", stop }, false, true, "ready"],
    ["a row already stopping", { status: "running", stop }, true, true, "stopping"],
    ["a row waiting on approval", { status: "needs_approval", stop }, false, true, "ready"],
    [
      "a live row without write permission",
      { status: "running", stop },
      false,
      false,
      "needs-write",
    ],
    ["a row with no stop target", { status: "running", stop: null }, false, true, "none"],
    ...["completed", "failed", "cancelled", "interrupted"].map(
      (status) => [`a ${status} row`, { status, stop }, false, true, "none"] as const,
    ),
  ] as const)("%s: %s", (_name, rowInput, stopping, canOperate, kind) => {
    expect(backgroundWorkStopState(rowInput, { stopping, canOperate }).kind).toBe(kind);
  });

  it("names the missing write permission, not a generic failure", () => {
    expect(
      backgroundWorkStopState({ status: "running", stop }, { stopping: false, canOperate: false }),
    ).toEqual({
      kind: "needs-write",
      reason: STOP_NEEDS_WRITE_REASON,
    });
    expect(STOP_NEEDS_WRITE_REASON).toContain("写权限");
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

  it("stops a child session's own thread on its own computer, and offers nothing when the link is down", () => {
    const environmentId = EnvironmentId.make("other-computer");
    const [local, remote, stale] = backgroundWorkRowsFromChildren(
      [
        { threadId: ThreadId.make("c-local"), title: "本机", phase: "在做", activity: "" },
        {
          threadId: ThreadId.make("c-remote"),
          title: "别的电脑",
          phase: "在做",
          activity: "",
          environmentId,
          environmentLabel: "dev-a",
        },
        {
          threadId: ThreadId.make("c-stale"),
          title: "连不上",
          phase: "卡住",
          reason: "执行环境连不上",
          activity: "",
          stale: true,
          environmentId,
        },
      ],
      new Set(),
    );
    expect(local?.stop).toEqual({ kind: "thread", threadId: "c-local", environmentId: null });
    expect(remote?.stop).toEqual({ kind: "thread", threadId: "c-remote", environmentId });
    expect(stale?.stop).toBeNull();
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
        {
          phase: string;
          reason?: string;
          needsYou?: boolean;
          conclusion?: string | null;
          stale?: boolean;
        },
        string,
        string,
      ]
    > = [
      [{ phase: "在做", reason: "在跑" }, "running", "运行中"],
      [{ phase: "在做", reason: "正在启动" }, "running", "运行中"],
      [{ phase: "在做", reason: "排队中" }, "waiting", "等空位"],
      [{ phase: "在做", reason: "在等你回答" }, "needs_answer", "等你回答"],
      [{ phase: "卡住", reason: "没动静" }, "running", "运行中"],
      [{ phase: "卡住", reason: "超时" }, "running", "运行中"],
      [{ phase: "卡住", reason: "失败" }, "failed", "出错了"],
      [
        { phase: "卡住", reason: "等你批准：rm -rf dist", needsYou: true },
        "needs_approval",
        "等你批准",
      ],
      [{ phase: "卡住", reason: "等你批准改文件", needsYou: true }, "needs_approval", "等你批准"],
      [{ phase: "卡住", reason: "等你确认", needsYou: true }, "needs_approval", "等你批准"],
      [{ phase: "卡住", reason: "要重新登录", needsYou: true }, "needs_answer", "等你回答"],
      [
        { phase: "卡住", reason: "执行环境连不上", needsYou: true, stale: true },
        "running",
        "运行中",
      ],
      [{ phase: "卡住", reason: "构建脚本退出 1", needsYou: true }, "failed", "出错了"],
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
    // updatedAt moves when the pull request changes, so a finished child shows no running time.
    expect(built?.completedAt).toBeNull();
    expect(backgroundWorkElapsedText(built!, NOW)).toBeNull();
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
  it("counts needsYou on live rows only: not answers, past failures, queued, or finished rows", () => {
    const rows = [
      row({ id: "1", status: "running" }),
      row({ id: "2", status: "running" }),
      row({ id: "3", status: "waiting" }),
      row({ id: "4", status: "pending" }),
      row({ id: "5", status: "needs_approval", needsYou: true }),
      row({ id: "6", status: "needs_answer" }),
      row({ id: "7", status: "failed" }),
      // A failure the server marked needsYou is history once it ended; it must not stay in the count.
      row({ id: "7b", status: "failed", needsYou: true }),
      row({ id: "8", status: "completed" }),
      row({ id: "9", status: "cancelled" }),
      // Unreachable computer: still live, and the server says needsYou.
      row({ id: "10", status: "running", needsYou: true }),
    ];
    const counts = backgroundWorkCounts(rows);
    expect(counts).toEqual({ running: 2, attention: 2 });
    expect(backgroundWorkHeading(counts)).toBe("2 运行中 · 2 等你处理");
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

  it("filters rows by repo, keeps rows with no repo, and ignores a repo that is gone", () => {
    const rows = [row({ id: "a", repo: "web" }), row({ id: "b", repo: "api" }), row({ id: "c" })];
    const options = backgroundWorkRepoOptions(rows);
    // A row with no repo (c) is never hidden by a choice.
    expect(filterBackgroundWorkByRepo(rows, "api", options).map((r) => r.id)).toEqual(["b", "c"]);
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
    ).toBe("2 小时");
    expect(backgroundWorkElapsedText({ ...running, startedAt: null }, NOW)).toBeNull();
    // A finished row without an end time shows nothing rather than a running clock.
    expect(
      backgroundWorkElapsedText({ ...running, status: "completed", startedAt: started }, NOW),
    ).toBeNull();
  });
});

describe("child summaries folded into subagent rows", () => {
  const LOCAL = ThreadId.make("child-local");
  const REMOTE = ThreadId.make("remote-t");

  function subagentRow(
    patch: Partial<BackgroundWorkRowInput> & Pick<BackgroundWorkRowInput, "id">,
  ) {
    return row({ source: "subagent", status: "waiting", ...patch });
  }

  const approval = {
    threadId: LOCAL,
    title: "清缓存",
    phase: "卡住",
    reason: "等你批准：rm -rf dist",
    needsYou: true,
    activity: "等你批准：rm -rf dist",
    grandchildCount: 2,
  };
  const remoteRunning = {
    threadId: REMOTE,
    title: "改接口",
    phase: "在做",
    reason: "在跑",
    activity: "在改 api.ts",
    repo: "api",
    environmentLabel: "dev-a",
  };

  it("makes one row per session, matched by the local or the other-computer thread id", () => {
    const rows = [
      subagentRow({ id: "subagent:a", childThreadId: LOCAL, summaryThreadId: LOCAL }),
      subagentRow({ id: "subagent:b", status: "running", summaryThreadId: REMOTE }),
    ];
    const folded = applyChildSummaries(rows, [approval, remoteRunning]);
    expect(folded.rows.map((entry) => entry.id)).toEqual(["subagent:a", "subagent:b"]);
    expect([...folded.used].toSorted()).toEqual(["child-local", "remote-t"]);
    // Nothing is left over, so no second row is made for either session.
    expect(backgroundWorkRowsFromChildren([approval, remoteRunning], folded.used)).toEqual([]);
  });

  it("shows 等你批准 instead of 等空位, counts it, and says how many it delegated", () => {
    const folded = applyChildSummaries(
      [
        subagentRow({ id: "subagent:a", childThreadId: LOCAL, summaryThreadId: LOCAL }),
        subagentRow({ id: "subagent:b", status: "running", summaryThreadId: REMOTE }),
      ],
      [approval, remoteRunning],
    );
    const [local, remote] = folded.rows;
    expect(local).toMatchObject({ status: "needs_approval", needsYou: true, grandchildCount: 2 });
    expect(backgroundWorkRowStatusWord(local!).label).toBe("等你批准");
    expect(remote).toMatchObject({ status: "running", repo: "api", machine: "dev-a" });
    expect(backgroundWorkCounts(folded.rows)).toEqual({ running: 1, attention: 1 });
    expect(backgroundWorkSecondLineFor(local!, NOW, "等你批准")?.text).toBe(
      "等你批准：rm -rf dist · 它还派了 2 个",
    );
  });

  it("keeps the subagent's title, agent, times, and stop target", () => {
    const stop = { kind: "subagent" as const, threadId: LOCAL, subagentId: NodeId.make("n") };
    const [merged] = applyChildSummaries(
      [
        subagentRow({
          id: "subagent:a",
          title: "子代理标题",
          agentName: "Claude",
          startedAt: "2026-11-28T07:00:00.000Z",
          stop,
          childThreadId: LOCAL,
          summaryThreadId: LOCAL,
        }),
      ],
      [{ ...approval, createdAtMs: NOW }],
    ).rows;
    expect(merged).toMatchObject({
      title: "子代理标题",
      agentName: "Claude",
      startedAt: "2026-11-28T07:00:00.000Z",
      stop,
    });
  });

  it("lets a subagent that already ended keep its own final status", () => {
    const [merged] = applyChildSummaries(
      [
        subagentRow({
          id: "subagent:a",
          status: "failed",
          childThreadId: LOCAL,
          summaryThreadId: LOCAL,
        }),
      ],
      [{ ...approval, grandchildCount: 1 }],
    ).rows;
    expect(merged).toMatchObject({ status: "failed", needsYou: false, grandchildCount: 1 });
  });

  it("names the agent from the summary on a child row and on a subagent row that has none", () => {
    const agent = { provider: "Claude", model: "Claude Haiku 4.5" };
    const [child] = backgroundWorkRowsFromChildren([{ ...approval, agent }], new Set());
    expect(child?.agentName).toBe("Claude");
    const [merged] = applyChildSummaries(
      [subagentRow({ id: "subagent:a", childThreadId: LOCAL, summaryThreadId: LOCAL })],
      [{ ...approval, agent }],
    ).rows;
    expect(merged?.agentName).toBe("Claude");
    const [kept] = applyChildSummaries(
      [
        subagentRow({
          id: "subagent:a",
          agentName: "Codex",
          childThreadId: LOCAL,
          summaryThreadId: LOCAL,
        }),
      ],
      [{ ...approval, agent }],
    ).rows;
    expect(kept?.agentName).toBe("Codex");
    // An older server sends no agent: the slot stays blank.
    expect(backgroundWorkRowsFromChildren([approval], new Set())[0]?.agentName).toBeNull();
  });

  it("leaves a subagent with no summary untouched", () => {
    const lone = subagentRow({ id: "subagent:z", summaryThreadId: ThreadId.make("other") });
    const folded = applyChildSummaries([lone], [approval]);
    expect(folded.rows).toEqual([lone]);
    expect(folded.used.size).toBe(0);
  });

  it("keeps a timed-out child running and says so on the line", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: LOCAL,
          title: "跑测试",
          phase: "卡住",
          reason: "超时",
          activity: "超时",
          createdAtMs: NOW - 20 * MINUTE,
        },
      ],
      new Set(),
    );
    expect(built).toMatchObject({ status: "running", needsYou: false, progress: "超时" });
    expect(backgroundWorkCounts([built!])).toEqual({ running: 1, attention: 0 });
  });

  it("writes why an unreachable computer's child is stuck, not the old progress", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: REMOTE,
          title: "改接口",
          phase: "卡住",
          reason: "执行环境连不上",
          activity: "在改 api.ts",
          needsYou: true,
          stale: true,
          repo: "api",
          environmentLabel: "dev-a",
        },
      ],
      new Set(),
    );
    expect(built).toMatchObject({
      status: "running",
      needsYou: true,
      progress: "执行环境连不上",
      errorReason: "执行环境连不上",
    });
    expect(backgroundWorkSecondLineFor(built!, NOW, null)?.text).toBe(
      "api · dev-a · 执行环境连不上",
    );
  });

  it("does not repeat a wait the status word already names, but keeps one with detail", () => {
    const rows = backgroundWorkRowsFromChildren(
      [
        {
          threadId: LOCAL,
          title: "甲",
          phase: "卡住",
          reason: "等你确认",
          activity: "等你确认",
          needsYou: true,
        },
        {
          threadId: REMOTE,
          title: "乙",
          phase: "在做",
          reason: "在等你回答",
          activity: "在等你回答",
        },
        { ...approval, threadId: ThreadId.make("c3") },
      ],
      new Set(),
    );
    expect(rows.map((entry) => entry.progress)).toEqual([null, null, "等你批准：rm -rf dist"]);
  });

  it("leaves a bare 失败 to the status word instead of repeating it", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [{ threadId: LOCAL, title: "迁移", phase: "卡住", reason: "失败", activity: "失败" }],
      new Set(),
    );
    expect(built).toMatchObject({ status: "failed", progress: null });
    expect(backgroundWorkSecondLineFor(built!, NOW, "出错了")?.text).toBe("出错了");
  });
});

describe("second line text", () => {
  const base = row({ id: "x" });

  it("puts the status word first and joins the rest with a dot", () => {
    expect(
      backgroundWorkSecondLineFor({ ...base, progress: "在改 a.ts" }, NOW, "等你回答")?.text,
    ).toBe("等你回答 · 在改 a.ts");
    expect(backgroundWorkSecondLineFor(base, NOW, "等空位")?.text).toBe("等空位");
    expect(backgroundWorkSecondLineFor(base, NOW, null)).toBeNull();
  });

  it.each([
    ["本机等回答", { progress: "在等你回答" }, "等你回答", "在等你回答"],
    [
      "跨机等批准带电脑名",
      { progress: "等你批准命令", repo: "api", machine: "dev-a" },
      "等你批准",
      "api · dev-a · 等你批准命令",
    ],
    ["以词开头的句子", { progress: "等你批准：rm -rf dist" }, "等你批准", "等你批准：rm -rf dist"],
  ] as const)("does not write the status word twice: %s", (_name, patch, word, expected) => {
    const line = backgroundWorkSecondLineFor({ ...base, ...patch }, NOW, word);
    expect(line?.text).toBe(expected);
    expect((line?.text ?? "").split(word).length - 1).toBe(1);
  });
});

describe("background work repo label", () => {
  it("writes a local project as owner/name so it matches the other computers' repos", () => {
    expect(
      backgroundWorkRepoLabel({
        title: "fleet-ade",
        repositoryIdentity: { owner: "example", name: "fleet-ade" },
      }),
    ).toBe("example/fleet-ade");
    // No git remote: the title stands in.
    expect(backgroundWorkRepoLabel({ title: "scratch", repositoryIdentity: null })).toBe("scratch");
    expect(backgroundWorkRepoLabel({ title: "scratch", repositoryIdentity: { name: "x" } })).toBe(
      "scratch",
    );
    expect(backgroundWorkRepoLabel(null)).toBeNull();
  });
});

describe("detail pane source", () => {
  const native = {
    id: NodeId.make("node-d"),
    threadId: ThreadId.make("parent"),
    runId: "run-1",
    origin: "provider_native",
    nativeTaskRef: { strength: "strong", nativeId: "native-d" },
    title: "修登录",
    prompt: "  先读 README。\n再改登录页。  ",
    model: "claude-haiku-4-5",
    status: "running",
    result: null,
    startedAt: at(NOW - 10 * MINUTE),
    completedAt: null,
    updatedAt: at(NOW - MINUTE),
    childThreadId: ThreadId.make("child-d"),
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("provider"),
  } as unknown as OrchestrationV2Subagent;

  // One row per provider, each in the shape its adapter writes.
  it.each([
    ["codex native", { driver: "codex" }, "child-d"],
    ["grok native", { driver: "grok" }, "child-d"],
    ["claude native", { driver: "claudeAgent" }, null],
    ["antigravity native", { driver: "antigravity" }, null],
    ["acp registry native", { driver: "acpRegistry" }, null],
    ["claude delegated child session", { driver: "claudeAgent", origin: "app_owned" }, "child-d"],
  ] as const)("reads the thread of a %s subagent as %s", (_name, patch, thread) => {
    const [built] = backgroundWorkRowsFromSubagents([
      { ...native, ...patch, driver: ProviderDriverKind.make(patch.driver) },
    ] as never);
    expect(built?.detail?.thread?.threadId ?? null).toBe(thread);
    expect(built?.detail?.prompt).toBe("先读 README。\n再改登录页。");
  });

  it("takes the other computer's thread and environment for a remote child", () => {
    const [built] = backgroundWorkRowsFromSubagents([
      {
        ...native,
        origin: "app_owned",
        childThreadId: null,
        remoteChild: { environmentId: "dev-a", threadId: "there", label: "dev-a" },
      },
    ] as never);
    expect(built?.detail?.thread).toEqual({ threadId: "there", environmentId: "dev-a" });
  });

  it("folds the summary into a row that already exists and keeps its own instruction", () => {
    const rows = backgroundWorkRowsFromSubagents([
      { ...native, origin: "app_owned", childThreadId: ThreadId.make("child-d") },
    ] as never);
    const folded = applyChildSummaries(rows, [
      {
        threadId: ThreadId.make("child-d"),
        title: "修登录",
        phase: "在做",
        reason: "在跑",
        activity: "在改 login.ts",
        goalSummary: "登录页错误提示",
        branch: "feat/login",
        revision: 7,
        agent: { provider: "Claude", model: "Haiku 4.5" },
      },
    ]);
    expect(folded.rows[0]?.detail).toEqual({
      acceptsMessages: true,
      prompt: "先读 README。\n再改登录页。",
      modelName: "Haiku 4.5",
      thread: { threadId: "child-d", environmentId: null },
      hasSummary: true,
      goalSummary: "登录页错误提示",
      branch: "feat/login",
      revision: 7,
    });
  });

  it("makes a child-only row readable on the computer the summary names", () => {
    const [built] = backgroundWorkRowsFromChildren(
      [
        {
          threadId: ThreadId.make("remote-c"),
          title: "改接口",
          phase: "做完",
          reason: "已合并",
          activity: "",
          conclusion: "已合并",
          environmentId: "dev-a" as never,
        },
      ],
      new Set(),
    );
    expect(built?.detail).toMatchObject({
      prompt: null,
      thread: { threadId: "remote-c", environmentId: "dev-a" },
      hasSummary: true,
    });
  });
});

describe("detail pane model name", () => {
  const subagent = {
    id: NodeId.make("node-m"),
    threadId: ThreadId.make("parent"),
    runId: "run-1",
    origin: "provider_native",
    nativeTaskRef: { strength: "strong", nativeId: "native-m" },
    title: "x",
    prompt: "x",
    model: "claude-haiku-4-5",
    status: "running",
    result: null,
    startedAt: null,
    completedAt: null,
    updatedAt: at(NOW),
    childThreadId: null,
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("provider"),
  } as unknown as OrchestrationV2Subagent;

  it("takes the provider catalog's name when given one, and the slug otherwise", () => {
    const [plain] = backgroundWorkRowsFromSubagents([subagent]);
    expect(plain?.detail?.modelName).toBe("claude-haiku-4-5");
    const [named] = backgroundWorkRowsFromSubagents([subagent], {
      modelName: () => "Claude Haiku 4.5",
    });
    expect(named?.detail?.modelName).toBe("Claude Haiku 4.5");
  });
});

describe("isNarrowTaskSection", () => {
  it("is narrow under 240px, not at 240px or before the first measure", () => {
    expect([0, 208, 239, 240, 280].map(isNarrowTaskSection)).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
  });
});
