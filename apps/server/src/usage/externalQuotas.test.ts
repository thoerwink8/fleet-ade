// @effect-diagnostics anyUnknownInErrorContext:off globalErrorInEffectFailure:off -- the injected agy runner fails with whatever the process raised.
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  AGY_CACHE_MS,
  AGY_NOT_READY_MESSAGE,
  agyChildEnv,
  agyProbeAllowed,
  fetchMagpie,
  makeAgyQuotaReader,
  readMagpieQuotas,
  readMagpieUsage,
  parseAgyQuota,
  parseMagpieQuotas,
  parseMagpieUsage,
  quotaFailureMessage,
} from "./externalQuotas.ts";

const agy = {
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              remaining_fraction: 0.42,
              reset_time: "2026-11-21T14:52:07Z",
            },
            {
              id: "gemini-5h",
              remaining_fraction: 0.8,
              reset_time: "2026-11-15T10:52:07Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", remaining_fraction: 0.5, reset_time: "2026-11-22T04:32:49Z" },
            { id: "3p-5h", remaining_fraction: 0.1, reset_time: "2026-11-15T09:32:49Z" },
          ],
        },
      ],
    },
  },
};

describe("parseAgyQuota", () => {
  it("reads both groups and their windows", () => {
    expect(parseAgyQuota(agy)).toEqual({
      ok: true,
      groups: [
        {
          name: "Gemini",
          windows: [
            { label: "周额度", remainingPercent: 42, resetsAt: "2026-11-21T14:52:07Z" },
            { label: "5 小时额度", remainingPercent: 80, resetsAt: "2026-11-15T10:52:07Z" },
          ],
        },
        {
          name: "Claude 与 GPT",
          windows: [
            { label: "周额度", remainingPercent: 50, resetsAt: "2026-11-22T04:32:49Z" },
            { label: "5 小时额度", remainingPercent: 10, resetsAt: "2026-11-15T09:32:49Z" },
          ],
        },
      ],
    });
  });

  it("does not invent a full quota when the payload is unusable", () => {
    expect(parseAgyQuota(null)).toEqual({ ok: false, message: "读取失败：输出不是额度数据" });
    expect(parseAgyQuota({ command: { data: { groups: [{ buckets: [{}] }] } } })).toEqual({
      ok: false,
      message: "读取失败：额度窗口缺少剩余比例",
    });
  });
});

const autoSettings = {
  line: "auto" as const,
  proxyUrl: "",
  noProxy: "",
  extraCaCertPath: "",
  agentOverrides: {},
};

describe("agy quota failures", () => {
  it("names a missing binary, a timeout, a bad exit, and keeps stderr", () => {
    expect(
      quotaFailureMessage("agy", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" })),
    ).toBe("读取失败：找不到 agy");
    expect(
      quotaFailureMessage(
        "agy",
        Object.assign(new Error("Command failed: agy -p /quota --output-format json\n"), {
          signal: "SIGTERM",
          stderr: "dial tcp: i/o timeout",
        }),
      ),
    ).toBe("读取失败：agy 没有在时限内返回额度：dial tcp: i/o timeout");
    const stderr = "not json\n".repeat(40);
    const message = quotaFailureMessage(
      "agy",
      Object.assign(new Error("Command failed: agy -p /quota --output-format json\n"), {
        code: 1,
        stderr,
      }),
    );
    expect(
      message.startsWith("读取失败：Command failed: agy -p /quota --output-format json："),
    ).toBe(true);
    expect(
      message.length - "读取失败：Command failed: agy -p /quota --output-format json：".length,
    ).toBe(200);
  });

  it("passes the system proxy through because execFile skips the spawn patch", () => {
    const env = agyChildEnv(
      { PATH: "C:\\Windows\\System32", HTTP_PROXY: "http://stripped.example:1" },
      {
        settings: autoSettings,
        system: {
          proxyUrl: "http://127.0.0.1:7890",
          noProxy: "localhost",
          detail: "来自系统代理",
          available: true,
        },
        agents: [],
      },
    );
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.MSYS_NO_PATHCONV).toBe("1");
  });
});

describe("parseMagpieQuotas", () => {
  it("keeps remaining percent and reset time", () => {
    expect(
      parseMagpieQuotas({
        data: [
          {
            name: "Claude Code",
            windows: [{ name: "5 hours", remaining: 80, resetsAt: "2026-11-15T18:00:00Z" }],
          },
        ],
      }),
    ).toEqual({
      ok: true,
      groups: [
        {
          name: "Claude Code",
          windows: [
            { label: "5 小时额度", remainingPercent: 80, resetsAt: "2026-11-15T18:00:00Z" },
          ],
        },
      ],
    });
  });

  it("carries an account hint: alias first, else the user cut to its local part", () => {
    const window = { name: "5 hours", remaining: 80 };
    const result = parseMagpieQuotas({
      data: [
        { name: "A", alias: "work", user: "a@example.com", windows: [window] },
        { name: "A", user: "b@example.com", windows: [window] },
        { name: "A", user: "plain-user", windows: [window] },
        { name: "A", windows: [window] },
      ],
    });
    expect(result.ok && result.groups.map((group) => group.account)).toEqual([
      "work",
      "b",
      "plain-user",
      undefined,
    ]);
  });

  it("translates descriptive window and channel names, keeps product names", () => {
    const names = [
      "Cursor Models",
      "Other Models",
      "Free usage",
      "Total",
      "Grok Bot",
      "Daily pool",
      "Extra credits",
      "Total credits",
      "Weekly",
      "Gemini · 7 days",
      "1 day",
      "5 hours",
      "Brand New Thing",
    ];
    const result = parseMagpieQuotas({
      data: [
        { name: "Cursor", windows: names.map((name) => ({ name, remaining: 50 })) },
        { name: "Devin · Remote magpie", windows: [{ name: "1 day", remaining: 1 }] },
        { name: "Antigravity (local agy CLI)", windows: [{ name: "Limit", remaining: 1 }] },
        { name: "Antigravity Quota", windows: [{ name: "Limit", remaining: 1 }] },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.groups[0]?.windows.map((w) => w.label)).toEqual([
      "Cursor 模型",
      "其他模型",
      "免费用量",
      "合计",
      "Grok Bot",
      "每日额度池",
      "额外积分",
      "积分合计",
      "周额度",
      "Gemini · 周额度",
      "1 日额度",
      "5 小时额度",
      "Brand New Thing",
    ]);
    expect(result.groups.slice(1).map((g) => g.name)).toEqual([
      "Devin · 远端 magpie",
      "Antigravity（本机 agy）",
      "Antigravity 额度",
    ]);
  });

  it("fails closed when the body is not a quota list", () => {
    expect(parseMagpieQuotas({ data: [] }).ok).toBe(false);
    expect(parseMagpieQuotas("down")).toEqual({
      ok: false,
      message: "读取失败：输出不是额度数据",
    });
  });
});

describe("parseMagpieUsage", () => {
  it("sums tokens per agent and model", () => {
    expect(
      parseMagpieUsage({
        agents: [{ id: "omp", name: "omp", calls: 3, input: 10, output: 4, cost: 0.2 }],
        models: [{ model: "gpt", calls: 3, input: 10, output: 4, cache_read: 6, cost: 0.2 }],
      }),
    ).toEqual({
      ok: true,
      agents: [{ name: "omp", calls: 3, tokens: 14, costUsd: 0.2 }],
      models: [{ name: "gpt", calls: 3, tokens: 20, costUsd: 0.2 }],
    });
  });

  it("fails closed when the usage shape is missing", () => {
    expect(parseMagpieUsage({})).toEqual({ ok: false, message: "读取失败：输出不是用量数据" });
  });
});

const agyOk = JSON.stringify({
  command: {
    data: {
      groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", remaining_fraction: 0.5 }] }],
    },
  },
});

const countingRunner = (result: () => Effect.Effect<string, unknown>) => {
  const calls = { count: 0 };
  const run = Effect.suspend(() => {
    calls.count += 1;
    return result();
  });
  return { calls, run };
};

const provider = (overrides: {
  driver?: string;
  enabled?: boolean;
  installed?: boolean;
  status?: "authenticated" | "unauthenticated" | "unknown";
}) => ({
  driver: ProviderDriverKind.make(overrides.driver ?? "antigravity"),
  enabled: overrides.enabled ?? true,
  installed: overrides.installed ?? true,
  auth: { status: overrides.status ?? "authenticated" },
});

describe("agyProbeAllowed", () => {
  it("allows only an enabled, installed, signed-in Antigravity", () => {
    expect(agyProbeAllowed([provider({})])).toBe(true);
    expect(agyProbeAllowed([])).toBe(false);
    expect(agyProbeAllowed([provider({ enabled: false })])).toBe(false);
    expect(agyProbeAllowed([provider({ installed: false })])).toBe(false);
    expect(agyProbeAllowed([provider({ status: "unauthenticated" })])).toBe(false);
    expect(agyProbeAllowed([provider({ status: "unknown" })])).toBe(false);
    expect(agyProbeAllowed([provider({ driver: "codex" })])).toBe(false);
  });
});

describe("makeAgyQuotaReader", () => {
  it.effect("does not run agy when Antigravity is not allowed, even on refresh", () =>
    Effect.gen(function* () {
      const { calls, run } = countingRunner(() => Effect.succeed(agyOk));
      const read = makeAgyQuotaReader(run);
      const first = yield* read({ allowed: false, now: 0 });
      const refreshed = yield* read({ allowed: false, now: 1, refresh: true });
      expect(first).toEqual({ ok: false, message: AGY_NOT_READY_MESSAGE });
      expect(refreshed).toEqual(first);
      expect(calls.count).toBe(0);
    }),
  );

  it.effect("does not cache the not-allowed result, so a sign-in takes effect at once", () =>
    Effect.gen(function* () {
      const { calls, run } = countingRunner(() => Effect.succeed(agyOk));
      const read = makeAgyQuotaReader(run);
      yield* read({ allowed: false, now: 0 });
      const signedIn = yield* read({ allowed: true, now: 1 });
      expect(signedIn.ok).toBe(true);
      expect(calls.count).toBe(1);
    }),
  );

  it.effect("caches a failed result for the cache window", () =>
    Effect.gen(function* () {
      const { calls, run } = countingRunner(() => Effect.fail(new Error("boom")));
      const read = makeAgyQuotaReader(run);
      const first = yield* read({ allowed: true, now: 0 });
      const again = yield* read({ allowed: true, now: AGY_CACHE_MS - 1 });
      expect(first.ok).toBe(false);
      expect(again).toEqual(first);
      expect(calls.count).toBe(1);
      yield* read({ allowed: true, now: AGY_CACHE_MS });
      expect(calls.count).toBe(2);
    }),
  );

  it.effect("lets an explicit refresh skip the cache", () =>
    Effect.gen(function* () {
      const { calls, run } = countingRunner(() => Effect.succeed(agyOk));
      const read = makeAgyQuotaReader(run);
      yield* read({ allowed: true, now: 0 });
      yield* read({ allowed: true, now: 1, refresh: true });
      expect(calls.count).toBe(2);
    }),
  );
});

describe("magpie timeout", () => {
  const hangingFetch: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  it.effect("fails with a timeout reason instead of waiting forever", () =>
    Effect.gen(function* () {
      const quotas = yield* readMagpieQuotas({ fetch: hangingFetch, timeoutMs: 20 });
      const usage = yield* readMagpieUsage({ fetch: hangingFetch, timeoutMs: 20 });
      expect(quotas).toEqual({ ok: false, message: "读取失败：magpie 没有在时限内返回" });
      expect(usage).toEqual({ ok: false, message: "读取失败：magpie 没有在时限内返回" });
    }),
  );

  it.effect("passes an abort signal to fetch by default", () =>
    Effect.gen(function* () {
      let seen: AbortSignal | null | undefined;
      const spy: typeof fetch = async (_url, init) => {
        seen = init?.signal;
        return new Response("{}", { status: 200 });
      };
      yield* fetchMagpie("/v1/magpie/quotas", { fetch: spy });
      expect(seen).toBeInstanceOf(AbortSignal);
    }),
  );
});
