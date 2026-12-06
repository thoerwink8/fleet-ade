import * as DateTime from "effect/DateTime";
import type {
  EnvironmentId,
  OrchestrationV2RecentlyDeletedThread,
  OrchestrationV2ThreadTrashFailureCode,
} from "@t3tools/contracts";

import type { ConfirmCopy } from "./threadConfirmCopy";

const DAY_MS = 24 * 60 * 60 * 1_000;

type Instant = DateTime.DateTime | Date | string;

const instantMs = (value: Instant): number =>
  DateTime.isDateTime(value) ? DateTime.toEpochMillis(value) : new Date(value).getTime();

type TrashCapable = {
  readonly environment: {
    readonly capabilities: { readonly threadTrash?: boolean | undefined };
  };
};

/** A server that predates the trash deletes for good, so only it still asks first. */
export function environmentKeepsDeletedThreads(config: TrashCapable | null | undefined): boolean {
  return config?.environment.capabilities.threadTrash === true;
}

export function environmentsKeepingDeletedThreads<T extends TrashCapable>(
  environmentIds: ReadonlyArray<EnvironmentId>,
  configs: ReadonlyMap<EnvironmentId, T>,
): EnvironmentId[] {
  return environmentIds.filter((environmentId) =>
    environmentKeepsDeletedThreads(configs.get(environmentId)),
  );
}

/** Deleting asks only when some chosen thread lives where delete cannot be taken back. */
export function deleteNeedsConfirmation<T extends TrashCapable>(
  environmentIds: ReadonlyArray<EnvironmentId>,
  configs: ReadonlyMap<EnvironmentId, T>,
): boolean {
  return environmentIds.some(
    (environmentId) => !environmentKeepsDeletedThreads(configs.get(environmentId)),
  );
}

/** Whole days left before the server removes it; a day that has started counts as a day. */
export function daysUntilPurge(purgeAt: Instant, now: Instant): number {
  const remaining = instantMs(purgeAt) - instantMs(now);
  return Math.max(0, Math.ceil(remaining / DAY_MS));
}

export function purgeCountdownText(purgeAt: Instant, now: Instant): string {
  const days = daysUntilPurge(purgeAt, now);
  if (days === 0) return "即将自动永久删除";
  return `${days} 天后自动永久删除`;
}

export type RecentlyDeletedRow = OrchestrationV2RecentlyDeletedThread & {
  readonly environmentId: EnvironmentId;
};

export type RecentlyDeletedGroup = {
  readonly key: string;
  readonly projectTitle: string;
  readonly rows: ReadonlyArray<RecentlyDeletedRow>;
};

/** Newest deletion first inside a project; projects ordered by their newest deletion. */
export function groupRecentlyDeleted(
  rows: ReadonlyArray<RecentlyDeletedRow>,
): RecentlyDeletedGroup[] {
  const deletedMs = (row: RecentlyDeletedRow) => instantMs(row.deletedAt);
  const groups = new Map<string, { projectTitle: string; rows: RecentlyDeletedRow[] }>();
  for (const row of rows) {
    const key = `${row.environmentId}:${row.projectId}`;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { projectTitle: row.projectTitle, rows: [row] });
  }
  return [...groups]
    .map(([key, group]) => ({
      key,
      projectTitle: group.projectTitle,
      rows: group.rows.toSorted(
        (left, right) =>
          deletedMs(right) - deletedMs(left) || left.threadId.localeCompare(right.threadId),
      ),
    }))
    .toSorted(
      (left, right) =>
        deletedMs(right.rows[0]!) - deletedMs(left.rows[0]!) || left.key.localeCompare(right.key),
    );
}

/** Listed before a permanent delete, so the user sees what goes with each session. */
export function describeRecentlyDeletedContents(
  row: OrchestrationV2RecentlyDeletedThread,
): string[] {
  const lines = [`会话「${row.title}」的全部会话记录和附件`];
  if (row.sideChatCount > 0) lines.push(`${row.sideChatCount} 个侧聊`);
  lines.push("它的定时任务");
  if (row.worktreePath !== null)
    lines.push(`工作树目录 ${row.worktreePath} 不随会话删除，是否清理由存储里的规则决定`);
  return lines;
}

export function purgeConfirmCopy(
  rows: ReadonlyArray<OrchestrationV2RecentlyDeletedThread>,
): ConfirmCopy {
  const single = rows.length === 1 ? rows[0]! : null;
  const lines =
    single !== null
      ? ["将永久删除：", ...describeRecentlyDeletedContents(single).map((line) => `· ${line}`)]
      : [
          "将永久删除这些会话，连同它们的会话记录、附件、侧聊和定时任务：",
          ...rows.map((row) => `· ${row.title}`),
          ...(rows.some((row) => row.worktreePath !== null)
            ? ["它们的工作树目录不随会话删除，是否清理由存储里的规则决定。"]
            : []),
        ];
  lines.push("永久删除后无法恢复。");
  return {
    message: lines.join("\n"),
    options: {
      title: single !== null ? "永久删除这个会话？" : `永久删除 ${rows.length} 个会话？`,
      confirmLabel: "永久删除",
      variant: "destructive",
    },
  };
}

const TRASH_FAILURE_TEXT: Record<OrchestrationV2ThreadTrashFailureCode, string> = {
  "thread-not-deleted": "这个会话已经不在最近删除里了。",
  "thread-not-recoverable": "这个会话已被永久删除，或已不在最近删除里。",
  "cascade-member": "这是随另一个会话一起删除的侧聊，请恢复或永久删除那个会话。",
  "project-deleted": "它所在的项目已被删除，无法恢复。",
};

/** What a restore or permanent delete that the server refused tells the user. */
export function trashFailureText(
  code: OrchestrationV2ThreadTrashFailureCode | undefined,
): string | null {
  return code === undefined ? null : TRASH_FAILURE_TEXT[code];
}
