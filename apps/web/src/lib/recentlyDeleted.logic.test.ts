import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  daysUntilPurge,
  deleteNeedsConfirmation,
  environmentKeepsDeletedThreads,
  environmentsKeepingDeletedThreads,
  groupRecentlyDeleted,
  purgeConfirmCopy,
  purgeCountdownText,
  trashFailureText,
  type RecentlyDeletedRow,
} from "./recentlyDeleted.logic";

const config = (threadTrash: boolean | undefined) => ({
  environment: { capabilities: { threadTrash } },
});
const kept = EnvironmentId.make("kept");
const legacy = EnvironmentId.make("legacy");
const loading = EnvironmentId.make("loading");
const configs = new Map([
  [kept, config(true)],
  [legacy, config(undefined)],
]);

const row = (
  overrides: Omit<Partial<RecentlyDeletedRow>, "threadId"> & { threadId: string },
): RecentlyDeletedRow => ({
  environmentId: kept,
  projectId: ProjectId.make("project"),
  projectTitle: "项目",
  title: "会话",
  deletedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  purgeAt: DateTime.makeUnsafe("2026-12-08T00:00:00.000Z"),
  archived: false,
  sideChatCount: 0,
  worktreePath: null,
  ...overrides,
  threadId: ThreadId.make(overrides.threadId),
});

describe("which servers keep deleted threads", () => {
  it("lists the page only for a server that advertises the trash", () => {
    expect(environmentKeepsDeletedThreads(configs.get(kept))).toBe(true);
    expect(environmentKeepsDeletedThreads(configs.get(legacy))).toBe(false);
    expect(environmentKeepsDeletedThreads(undefined)).toBe(false);
    expect(environmentsKeepingDeletedThreads([kept, legacy, loading], configs)).toEqual([kept]);
    expect(environmentsKeepingDeletedThreads([legacy], configs)).toEqual([]);
  });

  it("asks before deleting when any chosen thread lives where delete is final", () => {
    expect(deleteNeedsConfirmation([kept], configs)).toBe(false);
    expect(deleteNeedsConfirmation([kept, legacy], configs)).toBe(true);
    // A server whose config has not loaded is not known to keep deleted threads.
    expect(deleteNeedsConfirmation([loading], configs)).toBe(true);
    expect(deleteNeedsConfirmation([], configs)).toBe(false);
  });
});

describe("countdown to automatic permanent deletion", () => {
  const purgeAt = "2026-12-08T00:00:00.000Z";
  it.each([
    ["2026-12-01T00:00:00.000Z", 7, "7 天后自动永久删除"],
    ["2026-12-07T12:00:00.000Z", 1, "1 天后自动永久删除"],
    ["2026-12-07T23:59:59.000Z", 1, "1 天后自动永久删除"],
    ["2026-12-08T00:00:00.000Z", 0, "即将自动永久删除"],
    ["2026-12-09T00:00:00.000Z", 0, "即将自动永久删除"],
  ])("at %s leaves %i days", (now, days, text) => {
    expect(daysUntilPurge(purgeAt, now)).toBe(days);
    expect(purgeCountdownText(DateTime.makeUnsafe(purgeAt), DateTime.makeUnsafe(now))).toBe(text);
  });
});

describe("grouping recently deleted threads", () => {
  it("orders projects and their threads by newest deletion", () => {
    const groups = groupRecentlyDeleted([
      row({ threadId: "old-a", deletedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z") }),
      row({
        threadId: "other",
        projectId: ProjectId.make("other"),
        projectTitle: "另一个",
        deletedAt: DateTime.makeUnsafe("2026-12-04T00:00:00.000Z"),
      }),
      row({ threadId: "new-a", deletedAt: DateTime.makeUnsafe("2026-12-03T00:00:00.000Z") }),
    ]);
    expect(groups.map((group) => [group.projectTitle, group.rows.map((r) => r.threadId)])).toEqual([
      ["另一个", ["other"]],
      ["项目", ["new-a", "old-a"]],
    ]);
  });

  it("keeps the same project id on two computers apart", () => {
    const groups = groupRecentlyDeleted([
      row({ threadId: "a" }),
      row({ threadId: "b", environmentId: legacy }),
    ]);
    expect(groups).toHaveLength(2);
  });
});

describe("permanent delete confirmation", () => {
  it("lists what goes with one session and what stays", () => {
    const copy = purgeConfirmCopy([
      row({ threadId: "a", title: "修复登录", sideChatCount: 2, worktreePath: "/work/login" }),
    ]);
    expect(copy.options).toMatchObject({
      title: "永久删除这个会话？",
      confirmLabel: "永久删除",
      variant: "destructive",
    });
    expect(copy.message).toContain("修复登录");
    expect(copy.message).toContain("会话记录和附件");
    expect(copy.message).toContain("2 个侧聊");
    expect(copy.message).toContain("定时任务");
    expect(copy.message).toContain("/work/login 不随会话删除");
    expect(copy.message).toContain("无法恢复");
  });

  it("names every session in a group and counts them", () => {
    const copy = purgeConfirmCopy([
      row({ threadId: "a", title: "第一个" }),
      row({ threadId: "b", title: "第二个" }),
    ]);
    expect(copy.options.title).toBe("永久删除 2 个会话？");
    expect(copy.message).toContain("第一个");
    expect(copy.message).toContain("第二个");
    expect(copy.message).not.toContain("不随会话删除");
  });
});

describe("refusals the server can give", () => {
  it.each([
    ["thread-not-deleted", "不在最近删除里"],
    ["thread-not-recoverable", "永久删除"],
    ["cascade-member", "另一个会话"],
    ["project-deleted", "项目已被删除"],
  ] as const)("explains %s in plain words", (code, expected) => {
    expect(trashFailureText(code)).toContain(expected);
  });

  it("leaves other failures to their own message", () => {
    expect(trashFailureText(undefined)).toBeNull();
  });
});
