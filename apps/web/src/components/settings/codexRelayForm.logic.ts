import {
  ClaudeRelay,
  CodexRelay,
  SETTINGS_SECRET_PLACEHOLDER,
  type CodexRelayCheckResult,
  type ProviderInstanceId,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface RelayHeaderRow {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
}

/** The form's values. A saved credential stays the placeholder the server sent until retyped. */
export interface RelayFormDraft {
  readonly baseUrl: string;
  readonly apiKey: SettingsSecretValue | undefined;
  /** The variable on the server computer that holds the key, as imported from a Codex config. Kept as it is until a key is typed in. */
  readonly apiKeyEnv?: string | undefined;
  readonly headers: ReadonlyArray<RelayHeaderRow>;
}

export interface RelayFormError {
  readonly field: "address" | "header" | "apiKey";
  readonly error: string;
}

/** Which API the endpoint speaks: what the form asks for, what a test posts to, and what a miss means. */
export type RelayProtocol = "openai" | "anthropic";

export type RelayFromDraft =
  | { readonly ok: true; readonly relay: CodexRelay | ClaudeRelay }
  | ({ readonly ok: false } & RelayFormError);

const decodeRelay = Schema.decodeUnknownOption(CodexRelay);
const decodeClaudeRelay = Schema.decodeUnknownOption(ClaudeRelay);
let headerRowId = 0;
export const makeRelayHeaderRow = (
  init: Partial<Omit<RelayHeaderRow, "id">> = {},
): RelayHeaderRow => ({
  id: `relay-header-${headerRowId++}`,
  name: "",
  value: "",
  sensitive: false,
  ...init,
});

export const emptyRelayDraft = (): RelayFormDraft => ({
  baseUrl: "",
  apiKey: undefined,
  headers: [],
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function relayDraftFromConfig(relay: unknown): RelayFormDraft {
  if (!isRecord(relay)) return emptyRelayDraft();
  const apiKey = relay.apiKey;
  return {
    baseUrl: typeof relay.baseUrl === "string" ? relay.baseUrl : "",
    apiKey:
      typeof apiKey === "string" || isRecord(apiKey) ? (apiKey as SettingsSecretValue) : undefined,
    ...(typeof relay.apiKeyEnv === "string" ? { apiKeyEnv: relay.apiKeyEnv } : {}),
    headers: (Array.isArray(relay.headers) ? relay.headers : []).flatMap((header: unknown) =>
      isRecord(header) && typeof header.name === "string"
        ? [
            makeRelayHeaderRow({
              name: header.name,
              value: typeof header.value === "string" ? header.value : "",
              sensitive: header.sensitive === true,
            }),
          ]
        : [],
    ),
  };
}

/**
 * The draft with a new address. A key named by a variable was imported for the old address, and
 * the server refuses to send it anywhere else, so a changed address drops it and asks for a key.
 */
export function withRelayAddress(draft: RelayFormDraft, baseUrl: string): RelayFormDraft {
  const { apiKeyEnv: _dropped, ...rest } = draft;
  return baseUrl.trim() === draft.baseUrl.trim() ? { ...draft, baseUrl } : { ...rest, baseUrl };
}

const ADDRESS_ERROR =
  "接口地址须以 http:// 或 https:// 开头，且不能带用户名、密码、? 参数或 # 片段。";

export function relayFromDraft(
  draft: RelayFormDraft,
  protocol: RelayProtocol = "openai",
): RelayFromDraft {
  const baseUrl = draft.baseUrl.trim();
  const headers = draft.headers
    .filter((row) => row.name.trim() !== "")
    .map(({ name, value, sensitive }) => ({ name: name.trim(), value, sensitive }));
  const apiKey =
    typeof draft.apiKey === "string" && draft.apiKey.trim() === "" ? undefined : draft.apiKey;
  const addressOnly = decodeRelay({ baseUrl, headers: [] });
  if (Option.isNone(addressOnly)) {
    return {
      ok: false,
      field: "address",
      error: baseUrl === "" ? "请输入接口地址。" : ADDRESS_ERROR,
    };
  }
  // Claude Code takes an address and a key only; the headers list is not part of its form.
  if (protocol === "anthropic") {
    // Without a key Claude Code would use whatever official login the computer has.
    if (apiKey === undefined) return { ok: false, field: "apiKey", error: "请输入密钥。" };
    const decodedClaude = decodeClaudeRelay({
      baseUrl,
      ...(apiKey === undefined ? {} : { apiKey }),
    });
    return Option.isSome(decodedClaude)
      ? { ok: true, relay: decodedClaude.value }
      : { ok: false, field: "address", error: ADDRESS_ERROR };
  }
  const decoded = decodeRelay({
    baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKey === undefined && draft.apiKeyEnv !== undefined
      ? { apiKeyEnv: draft.apiKeyEnv }
      : {}),
    headers,
  });
  if (Option.isNone(decoded)) {
    return {
      ok: false,
      field: "header",
      error:
        "请求头名称只能含字母、数字、“-”和“_”，不能是 authorization、host、content-length、content-type，名称不分大小写且不能重复。",
    };
  }
  return { ok: true, relay: decoded.value };
}

/** A saved sensitive value cannot be shown, so dropping the flag drops the placeholder with it. */
export function setRelayHeaderSensitive(row: RelayHeaderRow, sensitive: boolean): RelayHeaderRow {
  return {
    ...row,
    sensitive,
    value: !sensitive && row.value === SETTINGS_SECRET_PLACEHOLDER ? "" : row.value,
  };
}

export interface RelayPasteSplit {
  readonly baseUrl?: string;
  readonly apiKey?: string;
}

const URL_VALUE = /^https?:\/\/\S+$/i;
const KEY_NAME = /key|token|secret|authorization/i;
const URL_NAME = /^(base[_-]?url|api[_-]?base|api[_-]?url|endpoint|url|base)$/i;
const BARE_KEY = /^[\w.~+/=-]{8,}$/;
const NAMED_LINE = /^\s*(?:export\s+)?["']?([A-Za-z][\w.-]*)["']?\s*[=:](?!\/\/)\s*(.+?)\s*$/;

const cleanValue = (raw: string) =>
  raw
    .trim()
    .replace(/[,;]+$/, "")
    .replace(/^(["'`])(.*)\1$/, "$2")
    .trim();

const only = (values: ReadonlySet<string>) => (values.size === 1 ? [...values][0] : undefined);

function collectJsonStrings(
  node: unknown,
  out: Array<{ name: string; value: string }>,
  depth = 0,
): void {
  if (depth > 4 || node === null || typeof node !== "object") return;
  for (const [name, value] of Object.entries(node)) {
    if (typeof value === "string") out.push({ name, value });
    else collectJsonStrings(value, out, depth + 1);
  }
}

function parseJsonPairs(text: string): Array<{ name: string; value: string }> | null {
  for (const candidate of [text, `{${text}}`]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed === null || typeof parsed !== "object") continue;
      const pairs: Array<{ name: string; value: string }> = [];
      collectJsonStrings(parsed, pairs);
      return pairs;
    } catch {
      // Not JSON; the line reader below handles the rest.
    }
  }
  return null;
}

/**
 * Finds the address and key in a pasted block: two lines, `NAME=value` lines, or a JSON fragment.
 * A field that is missing or ambiguous (two different addresses or keys) is left out, never guessed.
 */
export function splitRelayPaste(text: string): RelayPasteSplit {
  const urls = new Set<string>();
  const namedKeys = new Set<string>();
  const bareKeys = new Set<string>();
  const take = (name: string | undefined, rawValue: string) => {
    const value = cleanValue(rawValue);
    if (value === "") return;
    if (URL_VALUE.test(value)) {
      urls.add(value);
    } else if (name !== undefined && URL_NAME.test(name)) {
      return;
    } else if (name !== undefined && KEY_NAME.test(name)) {
      const key = value.replace(/^Bearer\s+/i, "");
      if (key !== "" && !/\s/.test(key)) namedKeys.add(key);
    } else if (name === undefined && BARE_KEY.test(value)) {
      bareKeys.add(value);
    }
  };

  const jsonPairs = parseJsonPairs(text.trim());
  if (jsonPairs !== null) {
    for (const { name, value } of jsonPairs) take(name, value);
  } else {
    for (const line of text.split(/\r?\n/)) {
      const named = NAMED_LINE.exec(line);
      if (named !== null) {
        take(named[1], named[2] ?? "");
        continue;
      }
      for (const token of line.split(/[\s,]+/)) take(undefined, token);
    }
  }

  const baseUrl = only(urls);
  const apiKey = only(namedKeys) ?? (namedKeys.size === 0 ? only(bareKeys) : undefined);
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKey === undefined ? {} : { apiKey }),
  };
}

/** A paste fills the form only when it holds both an address and a key; anything less is typed as is. */
export function applyRelayPaste(draft: RelayFormDraft, text: string): RelayFormDraft | null {
  const { baseUrl, apiKey } = splitRelayPaste(text);
  if (baseUrl === undefined || apiKey === undefined) return null;
  return { ...draft, baseUrl, apiKey };
}

export function customModelsFromText(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    ),
  ];
}

export interface RelayCheckPresentation {
  readonly tone: "ok" | "error";
  readonly title: string;
  readonly detail: string;
}

const RELAY_CHECK_DETAIL: Record<string, string> = {
  ok: "接口接受了请求。",
  request_rejected: "接口收到了请求，只是不接受空请求，这是正常的。",
  rate_limited: "接口正在限流，稍后再试。",
  timeout: "等待超过 15 秒没有回应。",
  connection: "无法建立连接，请检查地址和网络。",
  not_found: "这个地址下没有 /responses，请检查地址是否漏了 /v1。",
  not_found_anthropic: "这个地址下没有 /v1/messages，地址通常不带 /v1，请检查。",
  server_error: "接口返回了服务端错误。",
  unexpected_status: "接口返回了意料之外的状态。",
  key_rejected: "接口拒绝了这个密钥。",
  forbidden: "接口拒绝访问（403），请检查密钥和请求头。",
};

/** Titles and reasons for a relay check; only the category is ever shown, never the relay's reply. */
export function describeRelayCheck(
  result: CodexRelayCheckResult,
  protocol: RelayProtocol = "openai",
): RelayCheckPresentation {
  const detail =
    RELAY_CHECK_DETAIL[
      result.reason === "not_found" && protocol === "anthropic"
        ? "not_found_anthropic"
        : result.reason
    ] ?? "";
  switch (result.status) {
    case "available":
      return { tone: "ok", title: "可用", detail };
    case "unreachable":
      return { tone: "error", title: "连不上", detail };
    case "unauthorized":
      return { tone: "error", title: "认证失败", detail };
  }
}

/**
 * A test that got through is the moment to ask the saved instance for its model list again: the
 * list comes from the same address. A relay that failed has no new list to offer, and an instance
 * not saved yet has nothing to refresh.
 */
export function shouldRefreshModelsAfterTest(
  result: CodexRelayCheckResult,
  instanceId: ProviderInstanceId | undefined,
): instanceId is ProviderInstanceId {
  return instanceId !== undefined && describeRelayCheck(result).tone === "ok";
}
