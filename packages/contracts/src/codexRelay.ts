import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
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

export const CodexConfigProvider = Schema.Struct({
  name: TrimmedNonEmptyString,
  baseUrl: Schema.optional(TrimmedNonEmptyString),
  wireApi: Schema.optional(TrimmedNonEmptyString),
  headerNames: Schema.Array(TrimmedNonEmptyString),
  envKey: Schema.optional(TrimmedNonEmptyString),
  hasExperimentalBearerToken: Schema.Boolean,
});
export type CodexConfigProvider = typeof CodexConfigProvider.Type;
export const ImportCodexConfigProviderInput = Schema.Struct({ name: TrimmedNonEmptyString });
export type ImportCodexConfigProviderInput = typeof ImportCodexConfigProviderInput.Type;
export const ImportedCodexConfigProvider = Schema.Struct({
  provider: CodexConfigProvider,
  relay: CodexRelay,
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
