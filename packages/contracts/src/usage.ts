import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  NonNegativeInt,
  PositiveInt,
  ProviderTurnId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/** Bump for incompatible UsageSummary changes; skipped unknown array variants need no bump. */
export const USAGE_CONTRACT_VERSION = 6 as const;

export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

/**
 * Adapters this build no longer scans. Old summaries still decode the literals so a
 * cross-version merge does not fail; display layers omit them from the live list.
 */
export const RETIRED_USAGE_PROVIDER_KINDS = ["cursor", "opencode", "pi", "muse"] as const;

const ACTIVE_USAGE_PROVIDER_KINDS = ["claude", "codex", "grok", "antigravity"] as const;

export const UsageProviderKind = Schema.Literals([
  ...ACTIVE_USAGE_PROVIDER_KINDS,
  ...RETIRED_USAGE_PROVIDER_KINDS,
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/** Sum uncached input, cache reads, and cache writes for input totals; reasoning is already included in output. */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  sourcePath: Schema.optional(TrimmedNonEmptyString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Absent from older servers; merges then estimate it from the unpriced record share. */
  unpricedTokens: Schema.optional(NonNegativeInt),
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: TrimmedNonEmptyString,
  /** Transcript directory device:inode distinguishes machines sharing a hostname and home path. */
  volumeId: Schema.String,
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Total this count; bucket counts double-count sessions spanning days or models. */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** Cached response during refresh; repeat with awaitRefresh for fresh data. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

/**
 * Matches a provider's original model ID, before usage model aliases apply. Omit provider to
 * match any; a string provider lets older clients carry selectors for providers they lack.
 */
export const UsageModelSelector = Schema.Struct({
  provider: Schema.optional(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
});
export type UsageModelSelector = typeof UsageModelSelector.Type;

/** Keeps records matching `include` (all when omitted) and not matching `exclude`. */
export const UsageModelFilter = Schema.Struct({
  include: Schema.optional(Schema.Array(UsageModelSelector)),
  exclude: Schema.optional(Schema.Array(UsageModelSelector)),
});
export type UsageModelFilter = typeof UsageModelFilter.Type;

export const UsageSummaryInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** IANA bucketing zone; offsets fail across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Accept an immediate answer from the last scan; its sources are marked refreshing. */
  provisional: Schema.optional(Schema.Boolean),
  modelFilter: Schema.optional(UsageModelFilter),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  sources: ForwardCompatibleArray(UsageSource),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  /** The filter the server applied; absent means unfiltered, including servers that predate filters. */
  modelFilter: Schema.optional(UsageModelFilter),
});
export type UsageSummary = typeof UsageSummary.Type;

export const SessionUsageTarget = Schema.Struct({
  provider: UsageProviderKind,
  sessionId: TrimmedNonEmptyString,
});
export type SessionUsageTarget = typeof SessionUsageTarget.Type;

export const SessionUsageInput = Schema.Struct({
  sessions: Schema.Array(SessionUsageTarget),
  /** Earliest timestamp (ISO) to consider when scanning transcript files. */
  sinceTime: Schema.optional(TrimmedNonEmptyString),
});
export type SessionUsageInput = typeof SessionUsageInput.Type;

export const SessionUsage = Schema.Struct({
  /** Priced USD cost matching the Usage page, or null when no priced usage exists. */
  costUsd: Schema.NullOr(Schema.Number),
  totals: UsageTokenTotals,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
});
export type SessionUsage = typeof SessionUsage.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}

/**
 * One stored usage sample for a provider turn. `granularity` is `invocation` when the provider
 * reports usage per model call, or `turn` when only a per-turn total exists. Token fields are
 * null when the provider does not report them; they are never zero-filled. Uncached input tokens
 * exclude cached reads and cache writes.
 */
export const TurnUsageRecord = Schema.Struct({
  threadId: ThreadId,
  providerTurnId: ProviderTurnId,
  driver: ProviderDriverKind,
  turnOrdinal: PositiveInt,
  invocationIndex: NonNegativeInt,
  /**
   * `invocation` rows are one model call each. `turn` rows are per-turn totals; a provider that
   * splits usage per model writes several turn rows for one turn, so neither row count nor
   * invocationIndex counts model calls.
   */
  granularity: Schema.Literals(["invocation", "turn"]),
  /** Provider-native invocation identity, such as a Claude message id, when one exists. */
  nativeInvocationId: Schema.NullOr(TrimmedNonEmptyString),
  model: Schema.NullOr(TrimmedNonEmptyString),
  uncachedInputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  cacheCreationTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  reasoningTokens: Schema.NullOr(NonNegativeInt),
  /** Server-observed start of the invocation or turn; null when the stream marks no start. */
  startedAt: Schema.NullOr(Schema.String),
  /** End of the usage observation: generation end for invocations, turn end for turn totals. */
  endedAt: Schema.String,
  /** Generation time in milliseconds; null when neither the provider nor its stream bounds it. */
  durationMs: Schema.NullOr(NonNegativeInt),
  /** Provider-reported cost in USD, unpriced when null. */
  reportedCostUsd: Schema.NullOr(Schema.Number),
});
export type TurnUsageRecord = typeof TurnUsageRecord.Type;

export const ThreadTurnUsageInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadTurnUsageInput = typeof ThreadTurnUsageInput.Type;

export const ThreadTurnUsage = Schema.Struct({
  threadId: ThreadId,
  records: ForwardCompatibleArray(TurnUsageRecord),
});
export type ThreadTurnUsage = typeof ThreadTurnUsage.Type;

/**
 * One thread's token and cost totals. A token channel is null when no record reported it, never
 * zero-filled. `costUsd` is null when no record could be priced; with `unpricedRecords > 0` a
 * non-null cost covers only the priced records.
 */
export const ThreadUsageTotals = Schema.Struct({
  inputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  costUsd: Schema.NullOr(Schema.Number),
  pricedRecords: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
});
export type ThreadUsageTotals = typeof ThreadUsageTotals.Type;

export const ThreadUsageInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadUsageInput = typeof ThreadUsageInput.Type;

/** `subagents` sums every descendant subagent thread; null when the thread has none. */
export const ThreadUsage = Schema.Struct({
  threadId: ThreadId,
  self: ThreadUsageTotals,
  subagents: Schema.NullOr(ThreadUsageTotals),
  subagentCount: NonNegativeInt,
  total: ThreadUsageTotals,
});
export type ThreadUsage = typeof ThreadUsage.Type;

export class TurnUsageReadError extends Schema.TaggedError<TurnUsageReadError>()(
  "TurnUsageReadError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["queryFailed"]),
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return `Turn usage read failed (${this.reason}): ${this.detail}`;
  }
}
