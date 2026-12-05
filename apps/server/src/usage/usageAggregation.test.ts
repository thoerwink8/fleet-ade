import { describe, expect, it } from "@effect/vitest";

import {
  aggregateSessionUsage,
  aggregateThreadUsage,
  resolveModelAliases,
  type ThreadUsageRow,
  UsageAggregator,
} from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      cacheCreation1hCostPerToken: 2e-5,
      fast: {
        inputCostPerToken: 2e-5,
        outputCostPerToken: 1e-4,
        cacheReadCostPerToken: 2e-6,
        cacheCreationCostPerToken: 2.5e-5,
        cacheCreation1hCostPerToken: 4e-5,
      },
      ultrafast: null,
      contextTiers: [],
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(
  records: readonly UsageRecord[],
  timeZone = "UTC",
  resolution: "day" | "hour" = "day",
) {
  const hourlyBounds =
    resolution === "hour"
      ? {
          sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
          untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        }
      : {};
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    resolution,
    ...hourlyBounds,
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("splits a bucket's cost by category and speed", () => {
    const [bucket] = aggregate([record(), record({ speed: "fast" })]).buckets;

    expect(bucket).toMatchObject({
      costUsd: expect.closeTo(0.016875),
      categoryCostUsd: {
        input: expect.closeTo(0.003),
        cacheRead: expect.closeTo(0.003),
        cacheWrite: expect.closeTo(0.000375),
        output: expect.closeTo(0.0075),
      },
      fastCostUsd: expect.closeTo(0.01125),
      speedPremiumUsd: expect.closeTo(0.005625),
    });
    expect(bucket).not.toHaveProperty("ultrafastCostUsd");
  });

  it("merges partial copies of a key by channel maximum in the first copy's bucket", () => {
    const zeroTotals = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const partial = record({
      dedupeKey: "msg_1:",
      speed: "fast",
      reportedCostUsd: 1,
      totals: { ...record().totals, cachedInputTokens: 1200, outputTokens: 3, reasoningTokens: 5 },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      model: "claude-fable-5[1m]",
      timestampMs: Date.parse("2026-08-08T12:00:00Z"),
      sessionId: "session-fork",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 1000,
        cacheCreationTokens: 40,
        outputTokens: 264,
        reasoningTokens: 135,
      },
    });
    const zero = { ...partial, totals: zeroTotals, reportedCostUsd: null };
    const merged = {
      reportedCostUsd: 2,
      totals: { ...complete.totals, uncachedInputTokens: 100, cachedInputTokens: 1200 },
    };

    for (const copies of [
      [zero, partial, complete, complete],
      [complete, partial, zero, zero],
    ]) {
      const aggregator = new UsageAggregator({
        timeZone: "UTC",
        sinceDay: "2026-08-01",
        untilDay: "2026-08-31",
        rates,
      });
      copies.forEach((copy, index) => aggregator.add(copy, `${index}.jsonl`));
      const result = aggregator.finish();
      const expected = aggregate([{ ...copies[0]!, ...merged }]).buckets[0];

      expect(result.duplicatesDropped).toBe(3);
      expect(result.buckets).toEqual([{ ...expected, sourcePath: "0.jsonl" }]);
    }
  });

  it("does not count a key whose first copy fell outside the window", () => {
    const result = aggregate([
      record({ dedupeKey: "msg_1:", timestampMs: Date.parse("2026-07-01T12:00:00Z") }),
      record({ dedupeKey: "msg_1:", totals: { ...record().totals, outputTokens: 500 } }),
    ]);

    expect(result.duplicatesDropped).toBe(1);
    expect(result.outOfWindow).toBe(1);
    expect(result.buckets).toHaveLength(0);
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("finds the day at a quarter-hour zone's midnight across interleaved buckets", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T18:14:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z"), model: "claude-opus-5" }),
        record({ timestampMs: Date.parse("2026-08-01T18:16:00.000Z") }),
      ],
      "Asia/Kathmandu",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.model, bucket.records])).toEqual([
      ["2026-08-01", "claude-fable-5", 1],
      ["2026-08-02", "claude-fable-5", 2],
      ["2026-08-02", "claude-opus-5", 1],
    ]);
  });

  it("finds the day at a fixed offset's midnight between quarter hours", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T23:58:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T23:59:00.000Z") }),
      ],
      "+00:01",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.records])).toEqual([
      ["2026-08-01", 1],
      ["2026-08-02", 1],
    ]);
  });

  it("splits an hourly request into fixed buckets anchored to its exact start", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-07T02:40:13.944Z") }),
        record({ timestampMs: Date.parse("2026-08-07T03:40:13.944Z") }),
      ],
      "America/Los_Angeles",
      "hour",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.hourStart])).toEqual([
      ["2026-08-06", "2026-08-07T02:37:00.000Z"],
      ["2026-08-06", "2026-08-07T03:37:00.000Z"],
    ]);
  });

  it("uses an inclusive start and exclusive end for rolling windows", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-06T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-06T04:37:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:37:00.000Z") }),
      ],
      "UTC",
      "hour",
    );

    expect(result.outOfWindow).toBe(2);
    expect(result.buckets.map((bucket) => bucket.hourStart)).toEqual([
      "2026-08-06T04:37:00.000Z",
      "2026-08-07T03:37:00.000Z",
    ]);
  });

  it("counts tokens but not cost for a model with no rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("prefers a reported cost over the rate table", () => {
    const result = aggregate([record({ reportedCostUsd: 1.25 })]);

    expect(result.buckets[0]?.costUsd).toBe(1.25);
    expect(result.buckets[0]?.costSource).toBe("providerReported");
  });

  it("folds a mapped model into its target and prices it there", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ "example-preview": "claude-fable-5" }),
    });
    aggregator.add(record());
    aggregator.add(record({ model: "example-preview", rateModel: "example-preview-high" }));
    const result = aggregator.finish();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.model).toBe("claude-fable-5");
    expect(result.buckets[0]?.records).toBe(2);
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.00925, 9);
    expect(result.buckets[0]?.unpricedRecords).toBe(0);
  });
});

describe("resolveModelAliases", () => {
  it("follows chains to the final model and drops chains that enter a loop", () => {
    expect(
      resolveModelAliases({
        "preview[1m]": "preview",
        preview: "example-model",
        loop: "back",
        back: "loop",
        intoLoop: "loop",
        self: "self",
      }),
    ).toEqual(
      new Map([
        ["preview[1m]", "example-model"],
        ["preview", "example-model"],
      ]),
    );
  });
});

describe("aggregateSessionUsage", () => {
  it("merges deduped copies, applies aliases and overrides, and matches UsageAggregator cost", () => {
    const partial = record({
      dedupeKey: "msg_1:",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      model: "alias-model",
      rateModel: "ignored-rate-model",
    });
    const extra = record({
      model: "override-model",
      totals: {
        uncachedInputTokens: 1_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
    });

    const priceOverrides: RateTable = new Map([
      [
        "override-model",
        {
          inputCostPerToken: 2e-4,
          outputCostPerToken: 0,
          cacheReadCostPerToken: 0,
          cacheCreationCostPerToken: 0,
          cacheCreation1hCostPerToken: 0,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ],
    ]);
    const modelAliases = resolveModelAliases({ "alias-model": "claude-fable-5" });

    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      priceOverrides,
      modelAliases,
    });
    for (const item of [partial, complete, extra]) aggregator.add(item);
    const expectedCost = aggregator
      .finish()
      .buckets.reduce((total, bucket) => total + bucket.costUsd, 0);

    const session = aggregateSessionUsage([partial, complete, extra], {
      rates,
      priceOverrides,
      modelAliases,
    });
    expect(session.records).toBe(2);
    expect(session.unpricedRecords).toBe(0);
    expect(session.costUsd).toBeCloseTo(expectedCost, 6);
    expect(session.totals).toEqual({
      uncachedInputTokens: 1_100,
      cachedInputTokens: 1_000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    });
  });

  it("returns null costUsd for empty, unpriced, or zero-cost records", () => {
    expect(aggregateSessionUsage([], { rates }).costUsd).toBeNull();
    expect(
      aggregateSessionUsage([record({ model: "unknown-model" })], { rates }).costUsd,
    ).toBeNull();
    expect(aggregateSessionUsage([record({ reportedCostUsd: 0 })], { rates }).costUsd).toBeNull();
  });
});

describe("aggregateThreadUsage", () => {
  const row = (overrides: Partial<ThreadUsageRow> = {}): ThreadUsageRow => ({
    providerTurnId: "turn-1",
    granularity: "invocation",
    model: "claude-fable-5",
    uncachedInputTokens: 100,
    cachedInputTokens: 1000,
    cacheCreationTokens: 10,
    outputTokens: 50,
    reasoningTokens: null,
    reportedCostUsd: null,
    ...overrides,
  });

  it("prices like the usage page for the same tokens", () => {
    const thread = aggregateThreadUsage([row(), row({ providerTurnId: "turn-2" })], { rates });
    const page = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-07",
      untilDay: "2026-08-07",
      rates,
    });
    page.add(record());
    page.add(record({ sessionId: "session-b" }));
    const pageCost = page.finish().buckets.reduce((total, bucket) => total + bucket.costUsd, 0);
    expect(thread.costUsd).toBeCloseTo(pageCost, 12);
    expect(thread.inputTokens).toBe(2_220);
    expect(thread.cachedInputTokens).toBe(2_000);
    expect(thread.outputTokens).toBe(100);
  });

  it("counts a turn row once when invocation rows exist for that turn", () => {
    const totals = aggregateThreadUsage(
      [
        row({ providerTurnId: "turn-1", granularity: "invocation" }),
        row({ providerTurnId: "turn-1", granularity: "turn", uncachedInputTokens: 999 }),
        row({ providerTurnId: "turn-2", granularity: "turn" }),
      ],
      { rates },
    );
    expect(totals.pricedRecords).toBe(2);
    expect(totals.inputTokens).toBe(2_220);
  });

  it("reports unknown, not zero, when nothing was reported or priced", () => {
    const none = aggregateThreadUsage(
      [
        row({
          uncachedInputTokens: null,
          cachedInputTokens: null,
          cacheCreationTokens: null,
          outputTokens: null,
        }),
      ],
      { rates },
    );
    expect(none).toEqual({
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      costUsd: null,
      pricedRecords: 0,
      unpricedRecords: 0,
    });
    const unpriced = aggregateThreadUsage([row({ model: "unknown-model" }), row({ model: null })], {
      rates,
    });
    expect(unpriced.costUsd).toBeNull();
    expect(unpriced.unpricedRecords).toBe(2);
    expect(unpriced.outputTokens).toBe(100);
    // A provider-reported cost prices a model the table lacks.
    expect(
      aggregateThreadUsage([row({ model: "unknown-model", reportedCostUsd: 0.5 })], { rates })
        .costUsd,
    ).toBe(0.5);
  });

  it("applies model aliases like the usage page", () => {
    const totals = aggregateThreadUsage([row({ model: "alias-fable" })], {
      rates,
      modelAliases: resolveModelAliases({ "alias-fable": "claude-fable-5" }),
    });
    expect(totals.pricedRecords).toBe(1);
    expect(totals.costUsd).toBeCloseTo(100 * 1e-5 + 1000 * 1e-6 + 10 * 1.25e-5 + 50 * 5e-5, 12);
  });
});
