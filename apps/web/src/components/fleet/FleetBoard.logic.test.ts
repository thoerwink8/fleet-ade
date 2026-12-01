import { expect, it } from "vite-plus/test";
import type { FleetSummaryRow } from "@t3tools/contracts";
import {
  defaultFleetSource,
  disambiguateMachineNames,
  filterFleetRows,
  fleetFullReason,
  fleetMachineConnected,
  fleetMachineIds,
  fleetMachineName,
  fleetReason,
  fleetRowAttempt,
  fleetStaleReason,
  fleetStatusAge,
  fleetBoardStatusOf,
  fleetStatusCounts,
  fleetTaskActions,
  fleetTaskAttemptText,
  fleetTaskControlEntry,
  fleetTaskControlNote,
  fleetTaskControlSignals,
  fleetTaskLocationText,
  fleetTaskStateText,
  groupFleetRows,
  isFleetAwaitingRow,
} from "./FleetBoard.logic.ts";

const row = (input: Partial<FleetSummaryRow>): FleetSummaryRow => ({
  environmentId: "a",
  threadId: "thread",
  title: "任务",
  phase: "working",
  reason: "",
  needsYou: false,
  lastProgress: "",
  updatedAt: "2026-01-01T00:00:00Z",
  stale: false,
  revision: 1,
  ...input,
});

it("names machines from peer-link names, then local labels, then a fallback", () => {
  const linked = new Map([
    ["a", "链接名"],
    ["expired", "旧名"],
  ]);
  const directory = new Map([
    ["a", "本机名"],
    ["b", "机器乙"],
  ]);
  expect(fleetMachineName("a", linked, directory)).toBe("链接名");
  expect(fleetMachineName("b", linked, directory)).toBe("机器乙");
  expect(fleetMachineName("gone", linked, directory)).toBe("未命名电脑");
  expect(fleetMachineName("", linked, directory)).toBe("未命名电脑");
});

it("disambiguates duplicate machine names with a short environment id suffix", () => {
  const names = disambiguateMachineNames(
    ["env-alpha-1111", "env-beta-2222", "env-gamma-3333"],
    (id) => (id === "env-gamma-3333" ? "工作机" : "未命名电脑"),
  );
  expect(names.get("env-alpha-1111")).toBe("未命名电脑 (env-al)");
  expect(names.get("env-beta-2222")).toBe("未命名电脑 (env-be)");
  expect(names.get("env-gamma-3333")).toBe("工作机");
});

it("defaults the summary source to the requested or primary machine when eligible, else the first candidate", () => {
  expect(defaultFleetSource("primary", ["other", "primary", "third"])).toBe("primary");
  expect(defaultFleetSource("missing", ["other", "third"])).toBe("other");
  expect(defaultFleetSource(null, ["other", "third"])).toBe("other");
  expect(defaultFleetSource("primary", [])).toBeNull();
});

it("groups and filters a thousand rows without confusing issue searches", () => {
  const rows: FleetSummaryRow[] = Array.from({ length: 1000 }, (_, i) =>
    row({
      environmentId: i % 2 ? "b" : "a",
      threadId: String(i),
      repo: "repo",
      issue: i + 1,
      title: `任务 ${String.fromCharCode(65 + (i % 26))}`,
      phase: i === 150 ? "stuck" : "working",
      needsYou: i === 150,
    }),
  );
  rows.push({ ...rows[0]!, issue: 1510, title: "别的任务" });
  const groups = groupFleetRows(rows, (id) => id);
  expect(groups[0]?.environmentId).toBe("a");
  expect(groups[0]?.counts.needsYou).toBe(1);
  for (const search of ["151", "#151"]) {
    expect(filterFleetRows(rows, { search }).map((row) => row.issue)).toEqual([151]);
  }
  expect(filterFleetRows(rows, { status: "needsYou", machine: "a", repo: "repo" })[0]?.issue).toBe(
    151,
  );
});

it("searches title text and issue numbers loosely, but # only matches issue numbers", () => {
  const rows = [
    row({ threadId: "t1", title: "#4089 修机群看板", issue: 77 }),
    row({ threadId: "t2", title: "整理周报", issue: 4089 }),
    row({ threadId: "t3", title: "机群 PR-2", issue: 12 }),
  ];
  // A bare query matches title text loosely, but issue numbers exactly.
  expect(filterFleetRows(rows, { search: "4089" }).map((r) => r.threadId)).toEqual(["t1", "t2"]);
  expect(filterFleetRows(rows, { search: "89" }).map((r) => r.threadId)).toEqual(["t1"]);
  // # only searches issue numbers; titles that merely contain the digits stay out.
  expect(filterFleetRows(rows, { search: "#4089" }).map((r) => r.threadId)).toEqual(["t2"]);
  expect(filterFleetRows(rows, { search: "#89" }).map((r) => r.threadId)).toEqual([]);
  expect(filterFleetRows(rows, { search: "#4089 修" }).map((r) => r.threadId)).toEqual([]);
  expect(filterFleetRows(rows, { search: "#" }).map((r) => r.threadId)).toEqual(["t1", "t2", "t3"]);
});

it("filters by one status at a time and keeps needs-you out of stuck", () => {
  const rows = [
    row({ threadId: "need", needsYou: true, phase: "stuck" }),
    row({ threadId: "work", phase: "working" }),
    row({ threadId: "done", phase: "done" }),
    row({ threadId: "idle", phase: "stuck" }),
  ];
  expect(filterFleetRows(rows, { status: "needsYou" }).map((r) => r.threadId)).toEqual(["need"]);
  expect(filterFleetRows(rows, { status: "done" }).map((r) => r.threadId)).toEqual(["done"]);
  expect(filterFleetRows(rows, {}).map((r) => r.threadId)).toEqual([
    "need",
    "work",
    "done",
    "idle",
  ]);
  // A needs-you row is matched by needsYou, not by its stuck phase.
  expect(filterFleetRows(rows, { status: "stuck" }).map((r) => r.threadId)).toEqual(["idle"]);
});
it("counts statuses once, keeps needs-you out of phase, and marks offline rows", () => {
  const rows = [
    row({ threadId: "need", needsYou: true, phase: "stuck" }),
    row({ threadId: "stuck", phase: "stuck" }),
    row({ threadId: "work", phase: "working" }),
    row({ threadId: "done", phase: "done" }),
    row({ threadId: "offline", stale: true, staleReason: "environment offline" }),
  ];
  expect(fleetStatusCounts(rows)).toEqual({
    needsYou: 1,
    stuck: 1,
    working: 2,
    stopped: 0,
    done: 1,
    offline: 1,
  });
});

it("counts a machine offline only for stale rows marked environment offline", () => {
  const rows = [
    row({ environmentId: "a", stale: true, staleReason: "environment offline" }),
    row({ environmentId: "a", stale: true, staleReason: "lease lost" }),
    row({ environmentId: "a", stale: false, staleReason: "environment offline" }),
    row({ environmentId: "b", stale: true, staleReason: "environment offline" }),
  ];
  const groups = groupFleetRows(rows, (id) => id);
  expect(groups.find((g) => g.environmentId === "a")?.counts.offline).toBe(1);
  expect(groups.find((g) => g.environmentId === "b")?.counts.offline).toBe(1);
});

it("formats reasons, ages and machine names", () => {
  expect(fleetReason("waiting:command")).toBe("等你批准命令");
  expect(fleetReason("waiting:file-change")).toBe("等你批准改文件");
  expect(fleetReason("waiting:user_input")).toBe("在等你回答");
  expect(fleetReason("waiting:auth_refresh")).toBe("要重新登录");
  expect(fleetReason("x".repeat(81) + "\nsecret")).toBe("x".repeat(80));
  expect(fleetFullReason("waiting:command")).toBe("等你批准命令");
  expect(fleetFullReason("line1\nline2")).toBe("line1\nline2");
  expect(fleetStaleReason({ stale: true, staleReason: "environment offline" })).toBeNull();
  expect(fleetStaleReason({ stale: true, staleReason: "lease lost" })).toBe(
    "出错了 · 这台电脑已不在处理这单",
  );
  expect(fleetStaleReason({ stale: false, staleReason: "lease lost" })).toBeNull();
  expect(fleetStaleReason({ stale: true, staleReason: "awaiting machine" })).toBe(
    "出错了 · 等空位，没有能接手的电脑",
  );
  expect(fleetStaleReason({ stale: true, staleReason: "redispatch cap reached" })).toBe(
    "重试到头 · 不再自动重派",
  );
  const at = "2026-01-01T00:00:00Z";
  const now = Date.parse("2026-01-01T00:02:00Z");
  expect(fleetStatusAge(at, now, true)).toBe("状态截至 2 分钟前");
  expect(fleetStatusAge(at, now, false)).toBe("2 分钟前");
  expect(fleetStatusAge("not-a-date", now, true)).toBe("");
});

const subtask = (input: Partial<FleetSummaryRow> = {}) =>
  row({
    repo: "owner/repo",
    issue: 105,
    taskId: "child",
    parentTaskId: "root",
    attempt: 2,
    taskStatus: "working",
    ...input,
  });
const connected = { coordinatorConnected: true, canOperate: true, machineConnected: true };
const stop = { kind: "stop", label: "停止", enabled: true };
const redispatch = { kind: "redispatch", label: "重派", enabled: true };
const open = { kind: "open-session", label: "打开会话", enabled: true, threadId: "thread" };
const stopping = { kind: "stop", label: "正在停止", enabled: false, disabledReason: "正在停止" };

it.each([
  {
    name: "R",
    row: subtask(),
    signals: {},
    badge: "运行中",
    reason: null,
    board: [],
    detail: [open, stop],
  },
  {
    name: "P1",
    row: subtask({ reason: "awaiting pickup", threadId: undefined }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [{ ...open, threadId: "fleet:owner/repo:105:child:a2" }, stop],
  },
  {
    name: "needsYou",
    row: subtask({ needsYou: true, phase: "stuck", reason: "waiting:command" }),
    signals: {},
    badge: "等你处理",
    reason: "等你批准命令",
    board: [{ ...open, kind: "handle", label: "去处理" }],
    detail: [open, stop],
  },
  {
    name: "stopping",
    row: subtask(),
    signals: { stopping: true },
    badge: "运行中",
    reason: "正在停止",
    board: [],
    detail: [stopping],
  },
  {
    name: "C",
    row: subtask({ taskStatus: "cancelled", needsYou: true }),
    signals: {},
    badge: "已停止",
    reason: null,
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "P0 lease lost",
    row: subtask({ stale: true, staleReason: "lease lost", needsYou: true }),
    signals: {},
    badge: "出错了",
    reason: "甲电脑 已不在处理这一步",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "P0 missed pickup",
    row: subtask({
      reason: "awaiting pickup",
      threadId: undefined,
      stale: true,
      staleReason: "missed pickup",
    }),
    signals: {},
    badge: "出错了",
    reason: "甲电脑 没接手",
    board: [redispatch],
    detail: [redispatch],
  },
  {
    name: "no computer",
    row: subtask({ stale: true, staleReason: "awaiting machine", threadId: undefined }),
    signals: {},
    badge: "出错了",
    reason: "等空位，没有能接手的电脑",
    board: [redispatch],
    detail: [redispatch],
  },
  {
    name: "no computer with a session",
    row: subtask({ stale: true, staleReason: "awaiting machine" }),
    signals: {},
    badge: "出错了",
    reason: "等空位，没有能接手的电脑",
    board: [redispatch],
    detail: [redispatch],
  },
  {
    name: "missed pickup mark on a row that already reports work",
    row: subtask({ reason: "working", stale: true, staleReason: "missed pickup" }),
    signals: {},
    badge: "运行中",
    reason: null,
    board: [],
    detail: [open, stop],
  },
  {
    name: "unexpired pickup on a running task",
    row: subtask(),
    signals: {},
    badge: "运行中",
    reason: null,
    board: [],
    detail: [open, stop],
  },
  {
    name: "legacy done",
    row: row({ phase: "done" }),
    signals: {},
    badge: "已完成",
    reason: null,
    board: [],
    detail: [open],
  },
  {
    name: "legacy stuck",
    row: row({ phase: "stuck", reason: "tests failed\nlog" }),
    signals: {},
    badge: "出错了",
    reason: "tests failed",
    board: [],
    detail: [open],
  },
  {
    name: "legacy stopping",
    row: row({}),
    signals: { stopping: true },
    badge: "运行中",
    reason: "正在停止",
    board: [],
    detail: [],
  },
  {
    name: "pickup without a parent task",
    row: row({
      reason: "awaiting pickup",
      threadId: undefined,
      repo: "owner/repo",
      issue: 105,
      taskId: "child",
      attempt: 2,
    }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [],
  },
  {
    name: "pickup without a repo",
    row: subtask({ reason: "awaiting pickup", threadId: undefined, repo: undefined }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [stop],
  },
  {
    name: "pickup without an issue",
    row: subtask({ reason: "awaiting pickup", threadId: undefined, issue: undefined }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [stop],
  },
  {
    name: "pickup without a task id",
    row: subtask({ reason: "awaiting pickup", threadId: undefined, taskId: undefined }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [stop],
  },
  {
    name: "pickup without an attempt",
    row: subtask({ reason: "awaiting pickup", threadId: undefined, attempt: undefined }),
    signals: {},
    badge: "运行中",
    reason: "已交给 甲电脑，等它接手",
    board: [],
    detail: [stop],
  },
  {
    name: "running without a pickup reason keeps no invented thread",
    row: subtask({ threadId: undefined }),
    signals: {},
    badge: "运行中",
    reason: null,
    board: [],
    detail: [stop],
  },
  {
    name: "X failed",
    row: subtask({ taskStatus: "failed", phase: "done" }),
    signals: {},
    badge: "出错了",
    reason: "失败了（第 2 次）",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X diverged",
    row: subtask({ taskStatus: "interrupted", phase: "done", staleReason: "diverged" }),
    signals: {},
    badge: "出错了",
    reason: "分支和远端分叉",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X diverged reported as failed",
    row: subtask({ taskStatus: "failed", phase: "done", staleReason: "diverged" }),
    signals: {},
    badge: "出错了",
    reason: "分支和远端分叉",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X unreadable",
    row: subtask({ taskStatus: "failed", phase: "done", staleReason: "unreadable" }),
    signals: {},
    badge: "出错了",
    reason: "读不到远端",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X interrupted without a pickup reason",
    row: subtask({ taskStatus: "interrupted", phase: "done" }),
    signals: {},
    badge: "出错了",
    reason: "失败了（第 2 次）",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X failed on a later attempt",
    row: subtask({ taskStatus: "failed", phase: "done", attempt: 5 }),
    signals: {},
    badge: "出错了",
    reason: "失败了（第 5 次）",
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "X failed without an attempt",
    row: subtask({ taskStatus: "failed", phase: "done", attempt: undefined }),
    signals: {},
    badge: "出错了",
    reason: null,
    board: [redispatch],
    detail: [redispatch, open],
  },
  {
    name: "parent chain ended",
    row: subtask({ stale: true, staleReason: "lease lost" }),
    signals: { controlResult: { outcome: "refused", reason: "parent-ended" } as const },
    badge: "出错了",
    reason: "父活已结束",
    board: [],
    detail: [],
  },
  {
    name: "D",
    row: subtask({ taskStatus: "completed", phase: "working" }),
    signals: {},
    badge: "已完成",
    reason: null,
    board: [],
    detail: [open],
  },
  {
    name: "legacy session",
    row: row({ needsYou: true, phase: "stuck", reason: "waiting:command" }),
    signals: {},
    badge: "等你处理",
    reason: "等你批准命令",
    board: [{ ...open, kind: "handle", label: "去处理" }],
    detail: [open],
  },
])("presents $name on the fleet board", ({ row, signals, badge, reason, board, detail }) => {
  expect(fleetTaskStateText(row, { machineName: "甲电脑", ...signals })).toEqual({ badge, reason });
  expect(fleetTaskActions(row, { ...connected, ...signals })).toEqual({ board, detail });
});

it.each([
  {
    name: "coordinator disconnected",
    signals: { coordinatorConnected: false, canOperate: false },
    expected: { ...stop, enabled: false, disabledReason: "没连上协调者", replacement: "去连接" },
  },
  {
    name: "no operate permission",
    signals: { canOperate: false },
    expected: { ...stop, enabled: false, disabledReason: "没有操作权限", replacement: "去连接" },
  },
  { name: "stopping", signals: { stopping: true }, expected: stopping },
  {
    name: "refused:not-coordinator",
    signals: { controlResult: { outcome: "refused", reason: "not-coordinator" } as const },
    expected: { ...stop, enabled: false, disabledReason: "协调者换了，交回后再操作" },
  },
])("gates task control: $name", ({ name, signals, expected }) => {
  expect(fleetTaskActions(subtask(), { ...connected, ...signals }).detail).toEqual(
    name === "stopping" ? [expected] : [open, expected],
  );
  if (name !== "stopping") {
    const unavailable = { ...expected, kind: "redispatch", label: "重派" };
    expect(
      fleetTaskActions(subtask({ taskStatus: "cancelled" }), { ...connected, ...signals }),
    ).toEqual({
      board: [unavailable],
      detail: [unavailable, open],
    });
  }
});

it("keeps coordinator controls available when only the session's computer is disconnected", () => {
  expect(
    fleetTaskActions(subtask({ needsYou: true }), { ...connected, machineConnected: false }),
  ).toEqual({
    board: [],
    detail: [{ ...open, enabled: false, disabledReason: "没连上这台电脑" }, stop],
  });
});

it.each([
  { name: "assigned", row: subtask(), attempt: "第 2 次", location: "在 甲电脑" },
  { name: "legacy", row: row({}), attempt: null, location: "在 甲电脑" },
  {
    name: "legacy with an attempt",
    row: row({ attempt: 2 }),
    attempt: null,
    location: "在 甲电脑",
  },
  {
    name: "subtask without an attempt",
    row: subtask({ attempt: undefined }),
    attempt: null,
    location: "在 甲电脑",
  },
  {
    name: "later attempt",
    row: subtask({ attempt: 7 }),
    attempt: "第 7 次",
    location: "在 甲电脑",
  },
  {
    name: "unplaced",
    row: subtask({ stale: true, staleReason: "awaiting machine" }),
    attempt: "第 2 次",
    location: null,
  },
])("formats drawer details: $name", ({ row, attempt, location }) => {
  expect(fleetTaskAttemptText(row)).toBe(attempt);
  expect(fleetTaskLocationText(row, "甲电脑")).toBe(location);
});

it("names an unnamed computer in the pickup wording", () => {
  expect(
    fleetTaskStateText(subtask({ reason: "awaiting pickup", threadId: undefined })).reason,
  ).toBe("已交给 未命名电脑，等它接手");
});

it("keeps controls unavailable until coordinator permissions are known", () => {
  expect(fleetTaskActions(subtask(), {}).detail).toEqual([
    open,
    { ...stop, enabled: false, disabledReason: "没连上协调者", replacement: "去连接" },
  ]);
});

it("shows stopping while disconnected instead of offering a second action", () => {
  expect(
    fleetTaskActions(subtask(), { ...connected, coordinatorConnected: false, stopping: true })
      .detail,
  ).toEqual([stopping]);
});

it("shows the assigned computer for a task awaiting pickup", () => {
  expect(
    fleetTaskLocationText(subtask({ reason: "awaiting pickup", threadId: undefined }), "甲电脑"),
  ).toBe("在 甲电脑");
});

it("does not invent a session for a legacy row without a thread", () => {
  expect(
    fleetTaskActions(
      row({ repo: "owner/repo", issue: 105, taskId: "root", attempt: 2, threadId: undefined }),
      connected,
    ),
  ).toEqual({ board: [], detail: [] });
});

const AT = Date.parse("2026-01-01T00:00:00Z");

it("shows redispatching on the button and nothing else while a redispatch is in flight", () => {
  const failed = subtask({ taskStatus: "failed", attempt: 1 });
  expect(fleetTaskActions(failed, { ...connected, redispatching: true })).toEqual({
    board: [{ kind: "redispatch", label: "正在重派", enabled: false, disabledReason: "正在重派" }],
    detail: [
      { kind: "redispatch", label: "正在重派", enabled: false, disabledReason: "正在重派" },
      open,
    ],
  });
});

it.each([
  {
    name: "stop in flight",
    entry: { phase: "pending", kind: "stop", attempt: 2 },
    want: { stopping: true },
  },
  {
    name: "redispatch in flight",
    entry: { phase: "pending", kind: "redispatch", attempt: 2 },
    want: { redispatching: true },
  },
  {
    name: "stop accepted, holder still reporting running",
    entry: { phase: "stopped", attempt: 2, at: AT },
    want: { stopping: true },
  },
  {
    name: "stop accepted but the entry is two minutes old",
    entry: { phase: "stopped", attempt: 2, at: AT - 120_000 },
    want: {},
  },
  {
    name: "stop accepted for an older attempt",
    entry: { phase: "stopped", attempt: 1, at: AT },
    want: {},
  },
  {
    name: "refused:not-coordinator",
    entry: {
      phase: "refused",
      attempt: 2,
      at: AT,
      result: { outcome: "refused", reason: "not-coordinator" },
    },
    want: { controlResult: { outcome: "refused", reason: "not-coordinator" } },
  },
  { name: "failed call", entry: { phase: "failed", attempt: 2, at: AT, message: "x" }, want: {} },
  { name: "no click yet", entry: undefined, want: {} },
] as const)("control signals: $name", ({ entry, want }) => {
  expect(fleetTaskControlSignals(subtask(), entry, AT)).toEqual(want);
});

it("stops reading a stop as in flight once the row itself says cancelled", () => {
  const entry = { phase: "stopped", attempt: 2, at: AT } as const;
  expect(fleetTaskControlSignals(subtask({ taskStatus: "cancelled" }), entry, AT)).toEqual({});
  expect(fleetTaskStateText(subtask({ taskStatus: "cancelled" }), {}).badge).toBe("已停止");
});

it("never leaves a pending entry once the call settled: every outcome maps to a non-pending entry", () => {
  for (const kind of ["stop", "redispatch"] as const) {
    for (const outcome of [
      { outcome: "done" },
      { outcome: "already" },
      { outcome: "refused", reason: "still-running" },
      { failure: "offline" },
    ] as const) {
      expect(fleetTaskControlEntry(kind, 2, AT, outcome)?.phase).not.toBe("pending");
    }
  }
  expect(fleetTaskControlEntry("stop", 2, AT, null)).toBeUndefined();
  expect(fleetTaskControlEntry("redispatch", 2, AT, { outcome: "done" })).toBeUndefined();
  expect(fleetTaskControlEntry("stop", 2, AT, { outcome: "done" })).toEqual({
    phase: "stopped",
    attempt: 2,
    at: AT,
  });
});

it.each([
  { reason: "still-running", note: "还在运行，等它停下后再重派" },
  { reason: "completed", note: "已完成，不能再操作" },
  { reason: "no-machine", note: "没有能接手的电脑，等空位" },
  { reason: "not-subtask", note: "这一行不是子任务" },
  { reason: "parent-ended", note: null },
  { reason: "not-coordinator", note: null },
] as const)("refused:$reason leaves the note $note", ({ reason, note }) => {
  const entry = fleetTaskControlEntry("redispatch", 2, AT, { outcome: "refused", reason });
  expect(fleetTaskControlNote(subtask(), entry, AT)).toBe(note);
});

it("shows why a call failed, then drops the note after two minutes or for another attempt", () => {
  const entry = fleetTaskControlEntry("stop", 2, AT, { failure: "连接断开" });
  expect(fleetTaskControlNote(subtask(), entry, AT)).toBe("无法停止：连接断开");
  expect(fleetTaskControlNote(subtask(), entry, AT + 120_000)).toBeNull();
  expect(fleetTaskControlNote(subtask({ attempt: 3 }), entry, AT)).toBeNull();
});

it("renders refused:parent-ended and refused:not-coordinator through the pure functions", () => {
  const ended = fleetTaskControlEntry("redispatch", 2, AT, {
    outcome: "refused",
    reason: "parent-ended",
  });
  const failed = subtask({ taskStatus: "failed" });
  const signals = { ...connected, ...fleetTaskControlSignals(failed, ended, AT) };
  expect(fleetTaskStateText(failed, signals)).toEqual({ badge: "出错了", reason: "父活已结束" });
  expect(fleetTaskActions(failed, signals).board).toEqual([]);
  const moved = fleetTaskControlEntry("redispatch", 2, AT, {
    outcome: "refused",
    reason: "not-coordinator",
  });
  const movedSignals = { ...connected, ...fleetTaskControlSignals(failed, moved, AT) };
  expect(fleetTaskActions(failed, movedSignals).board).toEqual([
    {
      kind: "redispatch",
      label: "重派",
      enabled: false,
      disabledReason: "协调者换了，交回后再操作",
    },
  ]);
});

const boardRows = [
  subtask({ threadId: "running", taskId: "running" }),
  subtask({ threadId: "pickup", taskId: "pickup", reason: "awaiting pickup" }),
  subtask({
    threadId: "need",
    taskId: "need",
    needsYou: true,
    phase: "stuck",
    reason: "waiting:command",
  }),
  subtask({
    threadId: "missed",
    taskId: "missed",
    reason: "awaiting pickup",
    stale: true,
    staleReason: "missed pickup",
  }),
  subtask({
    threadId: "diverged",
    taskId: "diverged",
    reason: "awaiting pickup",
    taskStatus: "failed",
    stale: true,
    staleReason: "diverged",
  }),
  subtask({
    threadId: "failed",
    taskId: "failed",
    reason: "awaiting pickup",
    taskStatus: "failed",
  }),
  subtask({
    threadId: "stopped",
    taskId: "stopped",
    taskStatus: "cancelled",
    stale: true,
    staleReason: "lease lost",
  }),
];

it("counts, filters and groups the board by the badge each row shows", () => {
  const badge = (r: FleetSummaryRow) => fleetTaskStateText(r).badge;
  expect(boardRows.map(badge)).toEqual([
    "运行中",
    "运行中",
    "等你处理",
    "出错了",
    "出错了",
    "出错了",
    "已停止",
  ]);
  const members = {
    needsYou: ["need"],
    stuck: ["missed", "diverged", "failed"],
    working: ["running", "pickup"],
    stopped: ["stopped"],
    done: [],
  };
  expect(fleetStatusCounts(boardRows)).toEqual({
    needsYou: 1,
    stuck: 3,
    working: 2,
    stopped: 1,
    done: 0,
    offline: 0,
  });
  for (const [status, ids] of Object.entries(members)) {
    const found = filterFleetRows(boardRows, { status: status as keyof typeof members });
    expect(found.map((r) => r.threadId).toSorted()).toEqual(ids.toSorted());
    expect(found.every((r) => fleetBoardStatusOf(r) === status)).toBe(true);
  }
  const [group] = groupFleetRows(boardRows, (id) => id);
  expect(group?.counts).toEqual(fleetStatusCounts(boardRows));
  expect(group?.rows.map((r) => r.threadId)).toEqual([
    "need",
    "missed",
    "diverged",
    "failed",
    "running",
    "pickup",
    "stopped",
  ]);
});

it("counts a finished row under done even when it still needs you", () => {
  const done = row({ phase: "done", needsYou: false });
  expect(fleetBoardStatusOf(done)).toBe("done");
  expect(fleetBoardStatusOf(row({ phase: "done", needsYou: true }))).toBe("needsYou");
});

it("attempt-0 row keyed by the sentinel: awaiting-machine state, redispatch on board and detail, machine label is its state", () => {
  const waiting = subtask({
    environmentId: "awaiting-machine",
    threadId: undefined,
    attempt: undefined,
    stale: true,
    staleReason: "awaiting machine",
    reason: "awaiting pickup",
  });
  expect(fleetTaskStateText(waiting)).toEqual({
    badge: "出错了",
    reason: "等空位，没有能接手的电脑",
  });
  expect(fleetTaskActions(waiting, connected)).toEqual({
    board: [redispatch],
    detail: [redispatch],
  });
  expect(fleetMachineName("awaiting-machine", new Map(), new Map())).toBe("等空位");
  expect(fleetTaskAttemptText(waiting)).toBe("第 0 次");
  expect(fleetTaskLocationText(waiting, "未命名电脑")).toBeNull();
});

const waitingRow = () =>
  subtask({
    environmentId: "awaiting-machine",
    threadId: undefined,
    attempt: undefined,
    stale: true,
    staleReason: "awaiting machine",
    reason: "awaiting pickup",
  });

it("tells the waiting row from machine rows, and never asks it to be connected", () => {
  expect(isFleetAwaitingRow(waitingRow())).toBe(true);
  expect(isFleetAwaitingRow(subtask())).toBe(false);
  const none = new Set<string>();
  expect(fleetMachineConnected(waitingRow(), none)).toBe(true);
  expect(
    fleetTaskActions(waitingRow(), {
      ...connected,
      machineConnected: fleetMachineConnected(waitingRow(), none),
    }),
  ).toEqual({ board: [redispatch], detail: [redispatch] });
  expect(fleetMachineConnected(subtask({ environmentId: "a" }), none)).toBe(false);
  expect(fleetMachineConnected(subtask({ environmentId: "a" }), new Set(["a"]))).toBe(true);
});

it("reads an absent attempt on the waiting row as 0, and leaves other rows as reported", () => {
  expect(fleetRowAttempt(waitingRow())).toBe(0);
  expect(fleetRowAttempt(subtask({ attempt: 3 }))).toBe(3);
  expect(fleetRowAttempt(subtask({ attempt: undefined }))).toBeUndefined();
  expect(fleetTaskAttemptText(waitingRow())).toBe("第 0 次");
});

it("keeps the waiting row out of the machine filter options but not out of the board", () => {
  const rows = [
    subtask({ environmentId: "a" }),
    subtask({ environmentId: "b" }),
    waitingRow(),
    subtask({ environmentId: "a", taskId: "other" }),
  ];
  expect(fleetMachineIds(rows)).toEqual(["a", "b"]);
  expect(filterFleetRows(rows, {})).toHaveLength(4);
});
