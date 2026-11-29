import { formatContextWindowTokens } from "../../lib/contextWindow";
import { formatHeaderCostUsd } from "./threadHeaderMeta.logic";

export interface ContextDetailUsage {
  readonly inputTokens?: number | null | undefined;
  readonly cachedInputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly reasoningOutputTokens?: number | null | undefined;
  readonly promptCacheExpiresAt?: string | null | undefined;
  readonly sessionCostUsd?: number | null | undefined;
}

export interface ContextDetailRow {
  readonly key: "cache-hit" | "turn-output" | "prompt-cache" | "session-cost";
  readonly label: string;
  readonly fill: number | null;
  readonly value: string;
  readonly tooltipLines: readonly string[];
}

export type ContextSegmentKey = "cache" | "fresh" | "output" | "other" | "remaining";

export interface ContextSegment {
  readonly key: ContextSegmentKey;
  readonly label: string;
  readonly tokens: number;
  /** Share of the window, 0 to 100. The shares add up to 100. */
  readonly percent: number;
}

export interface ContextBarModel {
  readonly windowTokens: number;
  readonly usedTokens: number;
  readonly segments: readonly ContextSegment[];
  /** Auto-compaction position as a share of the window, or null when the provider gave none. */
  readonly tickPercent: number | null;
  readonly thresholdTokens: number | null;
}

export interface ContextBarInput {
  readonly maxTokens?: number | null | undefined;
  readonly usedTokens?: number | null | undefined;
  readonly inputTokens?: number | null | undefined;
  readonly cachedInputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
}

const SEGMENT_LABEL: Record<ContextSegmentKey, string> = {
  cache: "缓存前缀",
  fresh: "本轮新增",
  output: "最新输出",
  other: "其他已用",
  remaining: "剩余",
};

/**
 * Splits the window into cache prefix, new input, latest output, and what is left. A part the
 * provider did not report is left out, never drawn as 0. Used tokens that no reported part
 * explains become "other", so the parts always add up to the window. Returns null when there is
 * no window size or no reported part; the caller then falls back to the single used bar.
 */
export function buildContextBar(input: ContextBarInput): ContextBarModel | null {
  const windowTokens = finiteNonNegative(input.maxTokens);
  if (windowTokens === null || windowTokens <= 0) return null;
  const inputTokens = finiteNonNegative(input.inputTokens);
  const cachedInputTokens = finiteNonNegative(input.cachedInputTokens);
  const outputTokens = finiteNonNegative(input.outputTokens);

  const known: { key: ContextSegmentKey; tokens: number }[] = [];
  if (inputTokens !== null && cachedInputTokens !== null) {
    const cache = Math.min(cachedInputTokens, inputTokens);
    known.push({ key: "cache", tokens: cache }, { key: "fresh", tokens: inputTokens - cache });
  }
  if (outputTokens !== null) known.push({ key: "output", tokens: outputTokens });
  if (known.length === 0) return null;

  const knownSum = known.reduce((sum, part) => sum + part.tokens, 0);
  const used = finiteNonNegative(input.usedTokens) ?? knownSum;
  const parts = [...known];
  if (used > knownSum) parts.push({ key: "other", tokens: used - knownSum });

  // Over a full window the used parts shrink to fit; the last one takes the rounding.
  const usedSum = Math.max(used, knownSum);
  let shown: { key: ContextSegmentKey; tokens: number }[] = parts;
  if (usedSum > windowTokens) {
    let assigned = 0;
    shown = parts.map((part, index) => {
      const tokens =
        index === parts.length - 1
          ? windowTokens - assigned
          : Math.round((part.tokens / usedSum) * windowTokens);
      assigned += tokens;
      return { key: part.key, tokens };
    });
  }
  const remaining = Math.max(0, windowTokens - shown.reduce((sum, part) => sum + part.tokens, 0));
  shown = [...shown, { key: "remaining", tokens: remaining }];

  const threshold = finiteNonNegative(input.autoCompactThreshold);
  const hasTick = threshold !== null && threshold > 0 && threshold < windowTokens;
  return {
    windowTokens,
    usedTokens: Math.min(used, windowTokens),
    segments: shown.map((part) => ({
      key: part.key,
      label: SEGMENT_LABEL[part.key],
      tokens: part.tokens,
      percent: (part.tokens / windowTokens) * 100,
    })),
    tickPercent: hasTick ? (threshold / windowTokens) * 100 : null,
    thresholdTokens: hasTick ? threshold : null,
  };
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function buildContextDetailRows(
  usage: ContextDetailUsage,
  nowMs: number,
): readonly ContextDetailRow[] {
  const rows: ContextDetailRow[] = [];

  const inputTokens = finiteNonNegative(usage.inputTokens);
  const cachedInputTokens = finiteNonNegative(usage.cachedInputTokens);
  if (inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null) {
    const percent = Math.round(Math.max(0, Math.min(100, (cachedInputTokens / inputTokens) * 100)));
    rows.push({
      key: "cache-hit",
      label: "缓存命中",
      fill: percent,
      value: `${percent}%`,
      tooltipLines: [
        `缓存命中：${percent}%`,
        `命中 ${cachedInputTokens.toLocaleString("en-US")} / 输入 ${inputTokens.toLocaleString("en-US")} 词元`,
      ],
    });
  }

  const outputTokens = finiteNonNegative(usage.outputTokens);
  if (outputTokens !== null) {
    const reasoningOutputTokens = finiteNonNegative(usage.reasoningOutputTokens);
    const tooltipLines = [`本轮输出：${outputTokens.toLocaleString("en-US")} 词元`];
    if (reasoningOutputTokens !== null && reasoningOutputTokens > 0) {
      tooltipLines.push(`其中推理 ${reasoningOutputTokens.toLocaleString("en-US")} 词元`);
    }
    rows.push({
      key: "turn-output",
      label: "本轮输出",
      fill: null,
      value: formatContextWindowTokens(outputTokens),
      tooltipLines,
    });
  }

  if (typeof usage.promptCacheExpiresAt === "string" && usage.promptCacheExpiresAt.trim() !== "") {
    const expiresAtMs = Date.parse(usage.promptCacheExpiresAt);
    if (Number.isFinite(expiresAtMs) && Number.isFinite(nowMs)) {
      const remainingMs = expiresAtMs - nowMs;
      if (remainingMs <= 0) {
        rows.push({
          key: "prompt-cache",
          label: "提示缓存",
          fill: null,
          value: "已过期",
          tooltipLines: ["提示缓存：已过期"],
        });
      } else {
        const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
        const value = `约 ${remainingMinutes} 分钟后过期`;
        rows.push({
          key: "prompt-cache",
          label: "提示缓存",
          fill: null,
          value,
          tooltipLines: [`提示缓存：${value}`],
        });
      }
    }
  }

  const sessionCost = formatHeaderCostUsd(usage.sessionCostUsd);
  if (sessionCost !== null) {
    rows.push({
      key: "session-cost",
      label: "本会话花费",
      fill: null,
      value: sessionCost,
      tooltipLines: [`本会话花费：${sessionCost}`, "按用量页口径计费"],
    });
  }

  return rows;
}
