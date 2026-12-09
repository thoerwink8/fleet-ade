// @effect-diagnostics nodeBuiltinImport:off unknownInEffectCatch:off anyUnknownInErrorContext:off globalFetchInEffect:off -- agy is an external CLI; execFile keeps stderr and the timeout, and magpie failures stay text.
import * as NodeChildProcess from "node:child_process";

import type {
  ExternalQuotaGroups,
  ExternalQuotas,
  ExternalQuotaWindow,
  ExternalUsageReport,
  ExternalUsageRow,
  ServerProvider,
} from "@t3tools/contracts";
import {
  applyAgentNetworkEnvironment,
  type AgentNetworkSettings,
  type KnownAgentBinary,
  type SystemProxyRead,
} from "@t3tools/provider-core/server/networkEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { currentNetworkSnapshot } from "../network/snapshot.ts";

const MAGPIE_ORIGIN = "http://127.0.0.1:3425";
const AGY_TIMEOUT_MS = 20_000;
const ANTIGRAVITY_DRIVER = "antigravity";

const AGY_WINDOW_LABELS: Readonly<Record<string, string>> = {
  "gemini-weekly": "周额度",
  "gemini-5h": "5 小时额度",
  "3p-weekly": "周额度",
  "3p-5h": "5 小时额度",
};

const AGY_GROUP_LABELS: Readonly<Record<string, string>> = {
  "gemini-weekly": "Gemini",
  "gemini-5h": "Gemini",
  "3p-weekly": "Claude 与 GPT",
  "3p-5h": "Claude 与 GPT",
};

function externalQuotaFailure(message: string): ExternalQuotaGroups {
  return { ok: false, message };
}

function externalUsageFailure(message: string): ExternalUsageReport {
  return { ok: false, message };
}

function stderrExcerpt(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const stderr = Reflect.get(error, "stderr");
  if (typeof stderr !== "string") return "";
  return stderr.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function quotaFailureMessage(prefix: string, error: unknown): string {
  if (isTimeout(error)) {
    return prefix === "magpie"
      ? "读取失败：magpie 没有在时限内返回"
      : "读取失败：agy 没有在时限内返回额度";
  }
  if (isUnavailable(error)) return prefix === "magpie" ? "magpie 未运行" : "读取失败：找不到 agy";
  const stderr = stderrExcerpt(error);
  const detail = stderr.length > 0 ? `：${stderr}` : "";
  if (error instanceof Error && Reflect.get(error, "signal") === "SIGTERM") {
    return `读取失败：agy 没有在时限内返回额度${detail}`;
  }
  const text = error instanceof Error ? error.message : "未知原因";
  const line = text.split("\n")[0]?.trim().slice(0, 180) || "未知原因";
  return `读取失败：${line}${detail}`;
}

function isTimeout(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const name = Reflect.get(error, "name");
  return name === "TimeoutError" || name === "AbortError";
}

function isUnavailable(error: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (value: unknown): boolean => {
    if (value == null || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const code = Reflect.get(value, "code");
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ENOENT") return true;
    if (walk(Reflect.get(value, "cause"))) return true;
    const errors = Reflect.get(value, "errors");
    return Array.isArray(errors) && errors.some((entry) => walk(entry));
  };
  return walk(error);
}

function remainingPercent(fraction: number): number {
  return Math.round(fraction * 1000) / 10;
}

function windowFromBucket(bucket: unknown): ExternalQuotaWindow | null {
  if (bucket === null || typeof bucket !== "object") return null;
  const fraction = Reflect.get(bucket, "remaining_fraction");
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const id = Reflect.get(bucket, "id");
  const reset = Reflect.get(bucket, "reset_time");
  const key = typeof id === "string" ? id : "";
  return {
    label: AGY_WINDOW_LABELS[key] ?? "额度",
    remainingPercent: remainingPercent(fraction),
    ...(typeof reset === "string" && reset.length > 0 ? { resetsAt: reset } : {}),
  };
}

/** Official `agy -p /quota --output-format json`. A bad payload is a failure, never a full bar. */
export function parseAgyQuota(payload: unknown): ExternalQuotaGroups {
  const command =
    payload !== null && typeof payload === "object" ? Reflect.get(payload, "command") : undefined;
  const data =
    command !== null && typeof command === "object" ? Reflect.get(command, "data") : undefined;
  const groups =
    data !== null && typeof data === "object" ? Reflect.get(data, "groups") : undefined;
  if (!Array.isArray(groups)) return externalQuotaFailure("读取失败：输出不是额度数据");

  const byName = new Map<string, ExternalQuotaWindow[]>();
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    const buckets = Reflect.get(group, "buckets");
    if (!Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      const window = windowFromBucket(bucket);
      if (window === null) return externalQuotaFailure("读取失败：额度窗口缺少剩余比例");
      const id = Reflect.get(bucket, "id");
      const name =
        (typeof id === "string" ? AGY_GROUP_LABELS[id] : undefined) ??
        (typeof Reflect.get(group, "name") === "string"
          ? String(Reflect.get(group, "name"))
          : "额度");
      const list = byName.get(name) ?? [];
      list.push(window);
      byName.set(name, list);
    }
  }
  if (byName.size === 0) return externalQuotaFailure("读取失败：没有额度窗口");
  return {
    ok: true,
    groups: [...byName.entries()].map(([name, windows]) => ({ name, windows })),
  };
}

const QUOTA_WINDOW_NAMES: Readonly<Record<string, string>> = {
  "Cursor Models": "Cursor 模型",
  "Other Models": "其他模型",
  "Free usage": "免费用量",
  Total: "合计",
  Credits: "积分",
  "Extra credits": "额外积分",
  "Total credits": "积分合计",
  "Daily pool": "每日额度池",
  Weekly: "周额度",
  Limit: "上限",
};

/**
 * magpie reports window names in English. Descriptive words are translated here; product names
 * (Cursor, Grok Bot, Gemini) pass through, and so does any name this table does not know.
 */
function translateQuotaWindowName(raw: string): string {
  return raw
    .split(" · ")
    .map((part) => {
      const exact = QUOTA_WINDOW_NAMES[part];
      if (exact !== undefined) return exact;
      const hours = /^([0-9]+) hours?\b/.exec(part);
      if (hours) return part.replace(hours[0], `${hours[1]} 小时额度`);
      const days = /^([0-9]+) days?\b/.exec(part);
      if (days)
        return part.replace(days[0], Number(days[1]) === 7 ? "周额度" : `${days[1]} 日额度`);
      return part;
    })
    .join(" · ");
}

/** Channel names: keep product names, translate the descriptive tail magpie adds. */
function translateQuotaGroupName(raw: string): string {
  return raw
    .replace(/Remote magpie/g, "远端 magpie")
    .replace(/ ?\(local agy CLI\)/g, "（本机 agy）")
    .replace(/^Antigravity Quota$/, "Antigravity 额度");
}

function quotaWindow(entry: unknown): ExternalQuotaWindow | null {
  if (entry === null || typeof entry !== "object") return null;
  const remaining = Reflect.get(entry, "remaining");
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;
  const name = Reflect.get(entry, "name");
  const resetsAt = Reflect.get(entry, "resetsAt");
  const label = translateQuotaWindowName(
    typeof name === "string" && name.length > 0 ? name : "额度",
  );
  return {
    label,
    remainingPercent: Math.round(remaining * 10) / 10,
    ...(typeof resetsAt === "string" && resetsAt.length > 0 ? { resetsAt } : {}),
  };
}

/** Alias wins; otherwise the user, with an email cut to its local part so it fits a phone row. */
function magpieAccountHint(provider: object): string | undefined {
  const pick = (key: string): string | undefined => {
    const value = Reflect.get(provider, key);
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const raw = pick("alias") ?? pick("user");
  if (raw === undefined) return undefined;
  const at = raw.indexOf("@");
  return at > 0 ? raw.slice(0, at) : raw;
}

export function parseMagpieQuotas(payload: unknown): ExternalQuotaGroups {
  const data =
    payload !== null && typeof payload === "object" ? Reflect.get(payload, "data") : undefined;
  if (!Array.isArray(data)) return externalQuotaFailure("读取失败：输出不是额度数据");
  const groups = data.flatMap((provider) => {
    if (provider === null || typeof provider !== "object") return [];
    const windows = Reflect.get(provider, "windows");
    if (!Array.isArray(windows)) return [];
    const parsed = windows.flatMap((window) => {
      const next = quotaWindow(window);
      return next === null ? [] : [next];
    });
    if (parsed.length === 0) return [];
    const name = Reflect.get(provider, "name");
    const account = magpieAccountHint(provider);
    return [
      {
        name: translateQuotaGroupName(typeof name === "string" && name.length > 0 ? name : "渠道"),
        ...(account === undefined ? {} : { account }),
        windows: parsed,
      },
    ];
  });
  if (groups.length === 0) return externalQuotaFailure("读取失败：没有额度窗口");
  return { ok: true, groups };
}

function usageRow(entry: unknown): ExternalUsageRow | null {
  if (entry === null || typeof entry !== "object") return null;
  const calls = Reflect.get(entry, "calls");
  const cost = Reflect.get(entry, "cost");
  if (typeof calls !== "number" || typeof cost !== "number") return null;
  const parts = ["input", "output", "cache_read", "cache_write"] as const;
  let tokens = 0;
  for (const key of parts) {
    const value = Reflect.get(entry, key);
    if (typeof value === "number" && Number.isFinite(value) && value > 0) tokens += value;
  }
  const name = Reflect.get(entry, "name");
  const model = Reflect.get(entry, "model");
  const id = Reflect.get(entry, "id");
  const label =
    typeof name === "string" && name.length > 0
      ? name
      : typeof model === "string" && model.length > 0
        ? model
        : typeof id === "string"
          ? id
          : "";
  if (label.length === 0) return null;
  return { name: label, calls, tokens, costUsd: cost };
}

export function parseMagpieUsage(payload: unknown): ExternalUsageReport {
  if (payload === null || typeof payload !== "object") {
    return externalUsageFailure("读取失败：输出不是用量数据");
  }
  const agents = Reflect.get(payload, "agents");
  const models = Reflect.get(payload, "models");
  if (!Array.isArray(agents) || !Array.isArray(models)) {
    return externalUsageFailure("读取失败：输出不是用量数据");
  }
  return {
    ok: true,
    agents: agents.flatMap((entry) => {
      const row = usageRow(entry);
      return row === null ? [] : [row];
    }),
    models: models.flatMap((entry) => {
      const row = usageRow(entry);
      return row === null ? [] : [row];
    }),
  };
}

function parseJson(text: string): unknown {
  const start = text.indexOf("{");
  return JSON.parse(start < 0 ? text : text.slice(start));
}

export function agyChildEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  snapshot: {
    readonly settings: AgentNetworkSettings;
    readonly system: SystemProxyRead;
    readonly agents: readonly KnownAgentBinary[];
  },
): Record<string, string> {
  return applyAgentNetworkEnvironment({
    hostEnv: { ...hostEnv, MSYS_NO_PATHCONV: "1" },
    settings: snapshot.settings,
    systemProxy: snapshot.system,
    target: { command: "agy", args: ["-p", "/quota", "--output-format", "json"] },
    agents: snapshot.agents,
  });
}

export type AgyRunner = Effect.Effect<string, unknown>;

const runAgy: AgyRunner = Effect.tryPromise({
  try: () =>
    new Promise<string>((resolve, reject) => {
      // execFile keeps Node's own spawn, so the network patch never sees this call.
      const env = agyChildEnv(process.env, currentNetworkSnapshot());
      NodeChildProcess.execFile(
        "agy",
        ["-p", "/quota", "--output-format", "json"],
        {
          timeout: AGY_TIMEOUT_MS,
          maxBuffer: 1_000_000,
          windowsHide: true,
          encoding: "utf8",
          env,
        },
        (error, out, err) => {
          if (error) {
            if (typeof err === "string" && err.length > 0) Reflect.set(error, "stderr", err);
            reject(error);
            return;
          }
          resolve(out);
        },
      );
    }),
  catch: (cause) => cause,
});

/** Tests swap the process runner here; production keeps the real `agy` call. */
export const AgyRunnerReference = Context.Reference<AgyRunner>("t3/usage/AgyRunner", {
  defaultValue: () => runAgy,
});

export const AGY_NOT_READY_MESSAGE = "未读取：这台电脑上的 Antigravity 未启用或未登录";

/**
 * `agy -p /quota` opens a Google sign-in page when Antigravity is not signed in, so it may only
 * run when the provider snapshot says the agent is enabled, installed and signed in.
 */
export function agyProbeAllowed(
  providers: ReadonlyArray<Pick<ServerProvider, "driver" | "enabled" | "installed" | "auth">>,
): boolean {
  return providers.some(
    (provider) =>
      provider.driver === ANTIGRAVITY_DRIVER &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status === "authenticated",
  );
}

const readAgyQuota = Effect.fn("readAgyQuota")(function* (run: AgyRunner = runAgy) {
  return yield* run.pipe(
    Effect.match({
      onFailure: (error) => externalQuotaFailure(quotaFailureMessage("agy", error)),
      onSuccess: (text) => {
        try {
          return parseAgyQuota(parseJson(text));
        } catch {
          return externalQuotaFailure("读取失败：输出不是额度数据");
        }
      },
    }),
  );
});

export const AGY_CACHE_MS = 10 * 60 * 1000;

/** Holds the last agy result, failures included, so a failing probe is not repeated on every open. */
export const makeAgyQuotaReader = (run: AgyRunner = runAgy) => {
  let cache: { readonly at: number; readonly value: ExternalQuotaGroups } | null = null;
  return Effect.fn("agyQuotaReader")(function* (input: {
    readonly allowed: boolean;
    readonly now: number;
    /** An explicit refresh skips the cache but still needs `allowed`. */
    readonly refresh?: boolean;
  }) {
    if (!input.allowed) return externalQuotaFailure(AGY_NOT_READY_MESSAGE);
    if (input.refresh !== true && cache !== null && input.now - cache.at < AGY_CACHE_MS) {
      return cache.value;
    }
    const value = yield* readAgyQuota(run);
    cache = { at: input.now, value };
    return value;
  });
};

const MAGPIE_TIMEOUT_MS = 8_000;

export const fetchMagpie = (
  path: string,
  options: { readonly fetch?: typeof fetch; readonly timeoutMs?: number } = {},
) =>
  Effect.tryPromise({
    try: () =>
      (options.fetch ?? fetch)(`${MAGPIE_ORIGIN}${path}`, {
        signal: AbortSignal.timeout(options.timeoutMs ?? MAGPIE_TIMEOUT_MS),
      }).then(async (response) => {
        if (!response.ok) throw new Error(`状态 ${response.status}`);
        return response.json() as Promise<unknown>;
      }),
    catch: (cause) => cause,
  });

export const readMagpieQuotas = Effect.fn("readMagpieQuotas")(function* (
  options?: Parameters<typeof fetchMagpie>[1],
) {
  return yield* fetchMagpie("/v1/magpie/quotas", options).pipe(
    Effect.match({
      onFailure: (error) => externalQuotaFailure(quotaFailureMessage("magpie", error)),
      onSuccess: (payload) => parseMagpieQuotas(payload),
    }),
  );
});

export const readMagpieUsage = Effect.fn("readMagpieUsage")(function* (
  options?: Parameters<typeof fetchMagpie>[1],
) {
  return yield* fetchMagpie("/v1/magpie/usage?period=today", options).pipe(
    Effect.match({
      onFailure: (error) => externalUsageFailure(quotaFailureMessage("magpie", error)),
      onSuccess: (payload) => parseMagpieUsage(payload),
    }),
  );
});

const EXTERNAL_PART_LABELS = {
  agy: "Antigravity 额度",
  magpieQuotas: "magpie 额度",
  magpieUsage: "magpie 今日用量",
} as const;

/**
 * A refresh that fails must not wipe a number the page already shows. Each part that failed this
 * time keeps its last good value, and `error` says which ones and why. A failure that is the
 * answer itself (Antigravity signed out) replaces the old value.
 */
export function keepLastGoodQuotas(
  next: ExternalQuotas,
  previous: ExternalQuotas | undefined,
): { readonly value: ExternalQuotas; readonly error?: string } {
  if (previous === undefined) return { value: next };
  const errors: string[] = [];
  const pick = <K extends keyof typeof EXTERNAL_PART_LABELS>(key: K): ExternalQuotas[K] => {
    const fresh = next[key];
    if (fresh.ok || !previous[key].ok || fresh.message === AGY_NOT_READY_MESSAGE) return fresh;
    errors.push(`${EXTERNAL_PART_LABELS[key]}：${fresh.message}`);
    return previous[key];
  };
  const value: ExternalQuotas = {
    agy: pick("agy"),
    magpieQuotas: pick("magpieQuotas"),
    magpieUsage: pick("magpieUsage"),
  };
  return errors.length === 0 ? { value } : { value, error: errors.join("；") };
}
