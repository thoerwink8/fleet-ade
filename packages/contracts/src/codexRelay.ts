import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ProviderInstanceEnvironmentVariableName, ProviderInstanceId } from "./providerInstance.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

/** The headers Codex or the HTTP stack owns; a relay cannot override them. */
const RESERVED_RELAY_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "host",
  "content-length",
  "content-type",
]);

// Narrower than an RFC token on purpose: a dot would split the TOML key path Codex reads.
const RELAY_HEADER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
// Control characters split a header line or are not legal inside a TOML basic string.
const RELAY_HEADER_VALUE_FORBIDDEN = /[\u0000-\u001f\u007f]/;

const MAX_CODEX_RELAY_HEADERS = 32;

/** The base URL in the one spelling the continuation key and Codex config share, or undefined. */
function normalizeCodexRelayBaseUrl(value: string): string | undefined {
  // `URL` drops an empty query or fragment, so look at the text.
  if (value.includes("?") || value.includes("#")) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const CodexRelayBaseUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value: string) => normalizeCodexRelayBaseUrl(value) !== undefined, {
    expected: "an http or https URL without credentials, query, or fragment",
  }),
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (value) => Effect.succeed(normalizeCodexRelayBaseUrl(value) ?? value),
      encode: (value) => Effect.succeed(value),
    }),
  ),
);

const CodexRelayHeaderName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value: string) => RELAY_HEADER_NAME_PATTERN.test(value), {
    expected: "a header name of letters, digits, hyphens, and underscores",
  }),
  Schema.makeFilter((value: string) => !RESERVED_RELAY_HEADER_NAMES.has(value.toLowerCase()), {
    expected: "a header name other than authorization, host, content-length, or content-type",
  }),
);

export const CodexRelayHeader = Schema.Struct({
  name: CodexRelayHeaderName,
  value: TrimmedString.check(
    Schema.isMaxLength(4096),
    Schema.makeFilter((value: string) => !RELAY_HEADER_VALUE_FORBIDDEN.test(value), {
      expected: "a header value without control characters",
    }),
  ),
  /** The value is a credential: stored apart from the settings and reaching Codex only through the environment. */
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type CodexRelayHeader = typeof CodexRelayHeader.Type;

export const CodexRelay = Schema.Struct({
  baseUrl: CodexRelayBaseUrl,
  apiKey: Schema.optionalKey(SettingsSecretValue),
  /**
   * The name of an environment variable on the computer the server runs on that holds the key,
   * as a Codex config's `env_key` does. Only the name is saved; the value is read when Codex starts.
   * An `apiKey` typed in wins over it.
   */
  apiKeyEnv: Schema.optionalKey(ProviderInstanceEnvironmentVariableName),
  headers: Schema.Array(CodexRelayHeader)
    .check(
      Schema.isMaxLength(MAX_CODEX_RELAY_HEADERS),
      Schema.makeFilter(
        (headers: ReadonlyArray<CodexRelayHeader>) =>
          new Set(headers.map((header) => header.name.toLowerCase())).size === headers.length,
        { expected: "header names that differ ignoring case" },
      ),
    )
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type CodexRelay = typeof CodexRelay.Type;

/** Why a send to a relay failed, in the same terms as a check result; `ok` is not a failure. */
export const CodexRelayFailureReason = Schema.Literals([
  "request_rejected",
  "rate_limited",
  "timeout",
  "connection",
  "not_found",
  "server_error",
  "unexpected_status",
  "key_rejected",
  "forbidden",
]);
export type CodexRelayFailureReason = typeof CodexRelayFailureReason.Type;

/** What a relay check found, as a category only: nothing the relay sent back is ever included. */
export const CodexRelayCheckResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    reason: Schema.Literals(["ok", "request_rejected", "rate_limited"]),
  }),
  Schema.Struct({
    status: Schema.Literal("unreachable"),
    reason: Schema.Literals([
      "timeout",
      "connection",
      "not_found",
      "server_error",
      "unexpected_status",
    ]),
  }),
  Schema.Struct({
    status: Schema.Literal("unauthorized"),
    reason: Schema.Literals(["key_rejected", "forbidden"]),
  }),
]);
export type CodexRelayCheckResult = typeof CodexRelayCheckResult.Type;

/** One `[model_providers.*]` entry of the Codex config on the machine running the server; no credential value is in it. */
export const CodexConfigProvider = Schema.Struct({
  name: TrimmedNonEmptyString,
  baseUrl: Schema.optional(TrimmedNonEmptyString),
  wireApi: Schema.optional(TrimmedNonEmptyString),
  headerNames: Schema.Array(TrimmedNonEmptyString),
  envKey: Schema.optional(TrimmedNonEmptyString),
  hasExperimentalBearerToken: Schema.Boolean,
});
export type CodexConfigProvider = typeof CodexConfigProvider.Type;

export const CodexConfigImportErrorReason = Schema.Literals([
  "file_not_found",
  "unreadable",
  "invalid_toml",
  "provider_not_found",
  "unsupported_wire_api",
  "missing_base_url",
  "invalid_base_url",
  "instance_exists",
  "instance_not_found",
  "save_failed",
]);
export type CodexConfigImportErrorReason = typeof CodexConfigImportErrorReason.Type;

export class CodexConfigImportError extends Schema.TaggedError<CodexConfigImportError>()(
  "CodexConfigImportError",
  { reason: CodexConfigImportErrorReason, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The instance is created on the server, so the credential never reaches the client. */
/** Which agent's Codex home to read; without one, the default home of the computer the server runs on. */
export const ListCodexConfigProvidersInput = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId),
});
export type ListCodexConfigProvidersInput = typeof ListCodexConfigProvidersInput.Type;

export const ImportCodexConfigProviderInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  displayName: Schema.optional(TrimmedNonEmptyString),
});
export type ImportCodexConfigProviderInput = typeof ImportCodexConfigProviderInput.Type;

export const ImportedCodexConfigProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** `saved`: a key now sits in the server's secret store; `environment`: only a variable name was kept. */
  credential: Schema.Literals(["saved", "environment", "none"]),
  /** Header names that could not be carried over: their value lives in an environment variable or the name is not allowed. */
  skippedHeaderNames: Schema.Array(TrimmedNonEmptyString),
});
export type ImportedCodexConfigProvider = typeof ImportedCodexConfigProvider.Type;

export const TestCodexRelayInput = Schema.Struct({
  /**
   * The saved instance whose stored credentials stand in for any redacted key or sensitive header
   * value in `relay`, so a form with unsaved edits can be tested without retyping them.
   */
  instanceId: Schema.optional(ProviderInstanceId),
  relay: CodexRelay,
});
export type TestCodexRelayInput = typeof TestCodexRelayInput.Type;

export class CodexRelayTestError extends Schema.TaggedError<CodexRelayTestError>()(
  "CodexRelayTestError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * What Claude Code takes from a relay: an address and one bearer token, both only in the child's
 * environment. The token is required: Claude Code would otherwise fall back to an official login. It has no extra headers: a header value would have to ride in `ANTHROPIC_CUSTOM_HEADERS`,
 * a variable Claude Code's subprocess scrub does not recognize as a credential.
 */
export const ClaudeRelay = Schema.Struct({
  baseUrl: CodexRelay.fields.baseUrl,
  apiKey: SettingsSecretValue.check(
    Schema.makeFilter((value) => typeof value !== "string" || value !== "", {
      expected: "a non-empty key",
    }),
  ),
});
export type ClaudeRelay = typeof ClaudeRelay.Type;

export const TestClaudeRelayInput = Schema.Struct({
  /** As `TestCodexRelayInput.instanceId`: the saved Claude instance whose stored key stands in for a redacted one. */
  instanceId: Schema.optional(ProviderInstanceId),
  relay: ClaudeRelay,
});
export type TestClaudeRelayInput = typeof TestClaudeRelayInput.Type;
