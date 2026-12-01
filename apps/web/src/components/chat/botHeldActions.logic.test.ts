import { describe, expect, it } from "vite-plus/test";

import {
  countWithHeldActions,
  heldActionNamesEnvironment,
  heldActionOrigin,
  heldActionOutcomeText,
  heldActionProjectId,
  heldActionShown,
  heldActionTitle,
} from "./botHeldActions.logic";

describe("held action card text", () => {
  it("names the category the maintainer is being asked about", () => {
    expect(heldActionTitle({ category: "delete" })).toBe("暂缓动作 · 删除");
    expect(heldActionTitle({ category: "spend" })).toBe("暂缓动作 · 花钱");
  });

  it("links the thread it came from unless it is the one the bot works on now", () => {
    expect(heldActionOrigin({ originThreadId: "a", currentThreadId: "a" })).toEqual({
      kind: "current",
    });
    expect(heldActionOrigin({ originThreadId: "old", currentThreadId: "new" })).toEqual({
      kind: "thread",
      threadId: "old",
    });
  });

  it("words the action from its fields, never from the server's English summary", () => {
    const summary = "Recursive delete: rm -rf dist";
    expect(
      heldActionShown({ summary, action: { kind: "shell", command: "rm -rf ./dist" } }, null),
    ).toEqual({ kind: "code", text: "rm -rf ./dist" });
    const del = {
      summary,
      action: { kind: "t3-tool", name: "t3_project_delete", target: "p-1" },
    } as const;
    expect(heldActionShown(del, "demo")).toEqual({ kind: "text", text: "删除项目 demo" });
    expect(heldActionShown(del, null)).toEqual({ kind: "text", text: "删除项目 p-1" });
    expect(heldActionProjectId(del)).toBe("p-1");
    expect(
      heldActionShown({ summary, action: { kind: "mcp", server: "stripe", tool: "charge" } }, null),
    ).toEqual({ kind: "text", text: "stripe 的 charge" });
    expect(
      heldActionShown({ summary, action: { kind: "t3-tool", name: "other_tool" } }, null),
    ).toEqual({ kind: "code", text: "other_tool" });
    expect(heldActionProjectId({ action: { kind: "shell", command: "x" } })).toBeNull();
    expect(heldActionShown({ summary }, null)).toEqual({ kind: "code", text: summary });
  });

  // What the server stores as the target is the call's argument list as JSON.
  const fleetCreate = (input: Record<string, unknown>) =>
    ({
      summary: "Our own tool that starts a fleet subtask: fleet_task_create",
      action: { kind: "t3-tool", name: "fleet_task_create", target: JSON.stringify(input) },
    }) as const;
  const delegate = (input: Record<string, unknown>) =>
    ({
      summary: "Our own tool that starts a task in another environment: delegate_task",
      action: { kind: "t3-tool", name: "delegate_task", target: JSON.stringify(input) },
    }) as const;
  const names = new Map([["environment-box", "办公室电脑"]]);

  it.each([
    {
      row: "fleet_task_create names the subtask and the issue it hangs from",
      held: fleetCreate({ repo: "example/one", issue: 7, title: "拆出登录页", message: "m" }),
      text: "建子任务：拆出登录页（example/one#7）",
    },
    {
      row: "fleet_task_create without a title says it has none",
      held: fleetCreate({ repo: "example/one", issue: 7, message: "m" }),
      text: "建子任务：未命名（example/one#7）",
    },
    {
      row: "fleet_task_create with a blank title says it has none",
      held: fleetCreate({ repo: "example/one", issue: 7, title: "  " }),
      text: "建子任务：未命名（example/one#7）",
    },
    {
      row: "fleet_task_create without an issue leaves the brackets out",
      held: fleetCreate({ title: "拆出登录页" }),
      text: "建子任务：拆出登录页",
    },
    {
      row: "fleet_task_create with only a repository shows the repository",
      held: fleetCreate({ repo: "example/one", title: "拆出登录页" }),
      text: "建子任务：拆出登录页（example/one）",
    },
    {
      row: "fleet_task_create with only an issue number shows the number",
      held: fleetCreate({ issue: 7, title: "拆出登录页" }),
      text: "建子任务：拆出登录页（#7）",
    },
    {
      row: "delegate_task names the linked computer and opens with the brief",
      held: delegate({ task: "跑完整套测试并汇报", target: { environmentId: "environment-box" } }),
      text: "派活到 办公室电脑：跑完整套测试并汇报",
    },
    {
      row: "delegate_task falls back to the environment id when its name is not known",
      held: delegate({ task: "跑完整套测试", target: { environmentId: "environment-gone" } }),
      text: "派活到 environment-gone：跑完整套测试",
    },
    {
      row: "delegate_task keeps only the first 40 characters of a long brief",
      held: delegate({ task: "字".repeat(41), target: { environmentId: "environment-box" } }),
      text: `派活到 办公室电脑：${"字".repeat(40)}…`,
    },
    {
      row: "delegate_task keeps a brief of exactly 40 characters whole",
      held: delegate({ task: "字".repeat(40), target: { environmentId: "environment-box" } }),
      text: `派活到 办公室电脑：${"字".repeat(40)}`,
    },
    {
      row: "delegate_task folds line breaks in the brief into spaces",
      held: delegate({ task: "第一行\n\n  第二行", target: { environmentId: "environment-box" } }),
      text: "派活到 办公室电脑：第一行 第二行",
    },
    {
      row: "delegate_task without a brief says only where it goes",
      held: delegate({ target: { environmentId: "environment-box" } }),
      text: "派活到 办公室电脑",
    },
    {
      row: "delegate_task never splits a character in two at the cut",
      held: delegate({ task: "😀".repeat(41), target: { environmentId: "environment-box" } }),
      text: `派活到 办公室电脑：${"😀".repeat(40)}…`,
    },
  ])("$row", ({ held, text }) => {
    expect(heldActionShown(held, null, names)).toEqual({ kind: "text", text });
  });

  it.each([
    ["no target at all", { kind: "t3-tool", name: "fleet_task_create" }],
    ["a target that is not JSON", { kind: "t3-tool", name: "delegate_task", target: "{oops" }],
    [
      "a delegation that names no environment",
      { kind: "t3-tool", name: "delegate_task", target: '{"task":"x"}' },
    ],
  ] as const)("falls back to the tool name for %s", (_row, action) => {
    expect(heldActionShown({ summary: "s", action }, null, names)).toEqual({
      kind: "code",
      text: action.name,
    });
  });

  it("looks up computer names only for a task sent to another computer", () => {
    expect(heldActionNamesEnvironment(delegate({}))).toBe(true);
    expect(heldActionNamesEnvironment(fleetCreate({}))).toBe(false);
    expect(heldActionNamesEnvironment({ action: { kind: "shell", command: "x" } })).toBe(false);
    expect(heldActionNamesEnvironment({})).toBe(false);
  });

  it("turns an answer into a settled line and leaves idle and sending blank", () => {
    expect(heldActionOutcomeText({ status: "answered", resolution: "approve" })).toContain(
      "已批准",
    );
    expect(heldActionOutcomeText({ status: "answered", resolution: "decline" })).toContain(
      "已拒绝",
    );
    expect(heldActionOutcomeText({ status: "failed", message: "出错" })).toBe("出错");
    expect(heldActionOutcomeText({ status: "idle" })).toBeNull();
    expect(heldActionOutcomeText({ status: "sending", resolution: "approve" })).toBeNull();
  });
});

describe("header count", () => {
  it("adds the held actions to what waits on you and leaves running alone", () => {
    const counts = { running: 2, attention: 1 };
    expect(countWithHeldActions(counts, 3)).toEqual({ running: 2, attention: 4 });
    expect(countWithHeldActions(counts, 0)).toBe(counts);
  });
});
