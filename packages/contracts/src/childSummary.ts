import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Three phases only. Finer causes stay in `reason`, not in this enum. */
export const ChildSummaryPhase = Schema.Literals(["在做", "卡住", "做完"]);
export type ChildSummaryPhase = typeof ChildSummaryPhase.Type;

/**
 * Set only when `phase` is 做完. A failed lookup is 合并状态未知, never 等验收 or 已合并.
 * 没有 PR is a conclusion, not a stuck phase.
 */
export const ChildSummaryConclusion = Schema.Literals([
  "已合并",
  "等验收",
  "PR 已关闭",
  "没有 PR",
  "已取消",
  "合并状态未知",
]);
export type ChildSummaryConclusion = typeof ChildSummaryConclusion.Type;

export const CHILD_SUMMARY_PAGE_SIZE = 50;
export const CHILD_SUMMARY_IDLE_MS = 3 * 60 * 1000;
export const CHILD_SUMMARY_PUSH_MS = 2_000;
export const CHILD_SUMMARY_LINE_LIMIT = 80;
export const CHILD_SUMMARY_GOAL_LIMIT = 200;

const ChildSummaryFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type ChildSummaryFile = typeof ChildSummaryFile.Type;

/**
 * Who is running this child. `provider` and `model` are display names already
 * used elsewhere (Codex, Claude, Grok, Antigravity, ACP Registry, and the
 * model catalog). Absent on rows from older servers, and when this side has
 * no display name. Clients leave the slot blank.
 */
export const ChildSummaryAgent = Schema.Struct({
  provider: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
});
export type ChildSummaryAgent = typeof ChildSummaryAgent.Type;

/** The row the bar, the phone, and `t3_command_children` share. No transcript and no diff. */
export const ChildSummaryListItem = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: ThreadId,
  revision: PositiveInt,
  phase: ChildSummaryPhase,
  reason: Schema.String,
  conclusion: Schema.NullOr(ChildSummaryConclusion),
  needsYou: Schema.Boolean,
  activity: Schema.String,
  goalSummary: Schema.String,
  grandchildCount: NonNegativeInt,
  /** Set when this child itself delegated. Grandchildren are not separate rows. */
  grandchildNote: Schema.NullOr(Schema.String),
  createdAtMs: NonNegativeInt,
  updatedAt: Schema.String,
  /** Present when this child runs in a linked remote environment. */
  environmentId: Schema.optional(EnvironmentId),
  environmentLabel: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  repo: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  commit: Schema.optional(Schema.NullOr(Schema.String)),
  stale: Schema.optional(Schema.Boolean),
  staleReason: Schema.optional(Schema.String),
  agent: Schema.optional(ChildSummaryAgent),
  /**
   * The pull request this child opened; absent when it opened none and always absent for a child
   * on another computer. `state` is the stored text, "unknown" until the host has been read.
   * `url`, `title`, and `isDraft` are absent on rows from older servers and before the snapshot.
   */
  pr: Schema.optional(
    Schema.Struct({
      number: PositiveInt,
      state: Schema.String,
      url: Schema.optional(TrimmedNonEmptyString),
      title: Schema.optional(TrimmedNonEmptyString),
      isDraft: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type ChildSummaryListItem = typeof ChildSummaryListItem.Type;

export const ChildSummaryState = Schema.Literals(["unknown", "off", "none", "ready", "failed"]);
export type ChildSummaryState = typeof ChildSummaryState.Type;

/** Why the last summary call did not land; the values `CommandAssistRunResult.failed.reason` takes. */
export const ChildSummaryFailure = Schema.Literals(["调用失败", "超时"]);
export type ChildSummaryFailure = typeof ChildSummaryFailure.Type;

const nullOnOldServers = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

/**
 * Detail payload. CommandAssist fills the assist fields; a row that is off sends them null and
 * `summaryState: "off"`. A server that predates them decodes as "unknown" with nulls.
 */
export const ChildSummaryDetail = Schema.Struct({
  ...ChildSummaryListItem.fields,
  goal: Schema.String,
  avoid: Schema.String,
  files: Schema.Array(ChildSummaryFile).check(Schema.isMaxLength(5)),
  latestCommand: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  prNumber: Schema.NullOr(PositiveInt),
  outlook: Schema.NullOr(Schema.String),
  /** Written by hand-back. Null until that check runs. */
  handback: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  summaryState: ChildSummaryState.pipe(
    Schema.withDecodingDefault(Effect.succeed("unknown" as const)),
  ),
  /** The one sentence the model wrote about what the child is doing. */
  activityNote: nullOnOldServers(Schema.String),
  /** Why the child looks off goal; null when none, when marked a false positive, or when the row is off. */
  drift: nullOnOldServers(Schema.String),
  summaryFailure: nullOnOldServers(ChildSummaryFailure),
});
export type ChildSummaryDetail = typeof ChildSummaryDetail.Type;

export const CommandChildrenInput = Schema.Struct({
  threadId: ThreadId,
  cursor: Schema.optional(Schema.String),
});
export type CommandChildrenInput = typeof CommandChildrenInput.Type;

export const CommandChildrenPage = Schema.Struct({
  children: Schema.Array(ChildSummaryListItem),
  nextCursor: Schema.NullOr(Schema.String),
});
export type CommandChildrenPage = typeof CommandChildrenPage.Type;
/**
 * Stream payload. The first frame of every subscription, and of every reconnect, is a `snapshot`
 * of all rows (empty when there are none): a reader replaces what it holds. After it come
 * `upsert`s for changed rows and `deleted` for removed ones.
 */
export const ChildSummaryStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", { rows: Schema.Array(ChildSummaryListItem) }),
  Schema.TaggedStruct("upsert", { row: ChildSummaryListItem }),
  Schema.TaggedStruct("deleted", { threadId: ThreadId, parentThreadId: ThreadId }),
]);
export type ChildSummaryStreamEvent = typeof ChildSummaryStreamEvent.Type;

export const CommandChildDetailInput = Schema.Struct({
  threadId: ThreadId,
});
export type CommandChildDetailInput = typeof CommandChildDetailInput.Type;

export class ChildSummaryReadError extends Schema.TaggedError<ChildSummaryReadError>()(
  "ChildSummaryReadError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not read child session rows.";
  }
}

export class ChildSummaryCursorError extends Schema.TaggedError<ChildSummaryCursorError>()(
  "ChildSummaryCursorError",
  {},
) {
  override get message(): string {
    return "Child summary cursor is not valid.";
  }
}
