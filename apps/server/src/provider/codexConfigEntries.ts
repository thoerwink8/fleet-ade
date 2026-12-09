import { CodexConfigImportError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { parse, TomlError } from "smol-toml";

/** A `[model_providers.*]` entry as written, credentials included: it never leaves this module. */
export interface CodexConfigEntry {
  readonly name: string;
  readonly baseUrl: string | undefined;
  readonly wireApi: string | undefined;
  readonly envKey: string | undefined;
  readonly bearerToken: string | undefined;
  readonly httpHeaders: Readonly<Record<string, string>>;
  readonly envHeaderNames: ReadonlyArray<string>;
}

const isTable = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/**
 * The provider entries of a `config.toml`. A TOML error says where it stopped, never what the
 * line held: smol-toml's own message quotes the source, which may be a token.
 */
export const parseCodexConfigEntries = (
  source: string,
): Effect.Effect<ReadonlyArray<CodexConfigEntry>, CodexConfigImportError> =>
  Effect.try({
    try: () => parse(source),
    catch: (cause) =>
      new CodexConfigImportError({
        reason: "invalid_toml",
        detail:
          cause instanceof TomlError
            ? `The Codex config is not valid TOML (line ${cause.line}).`
            : "The Codex config is not valid TOML.",
      }),
  }).pipe(
    Effect.map((root) => {
      const providers = isTable(root.model_providers) ? root.model_providers : {};
      return Object.entries(providers).flatMap(([name, raw]): ReadonlyArray<CodexConfigEntry> => {
        if (!isTable(raw)) return [];
        const headers = isTable(raw.http_headers) ? raw.http_headers : {};
        const envHeaders = isTable(raw.env_http_headers) ? raw.env_http_headers : {};
        return [
          {
            name,
            baseUrl: text(raw.base_url),
            wireApi: text(raw.wire_api),
            envKey: text(raw.env_key),
            bearerToken: text(raw.experimental_bearer_token),
            httpHeaders: Object.fromEntries(
              Object.entries(headers).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            ),
            envHeaderNames: Object.keys(envHeaders),
          },
        ];
      });
    }),
  );
