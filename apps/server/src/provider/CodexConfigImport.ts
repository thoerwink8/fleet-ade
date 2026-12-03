import {
  CodexConfigImportError,
  CodexRelay,
  CodexRelayHeader,
  ProviderDriverKind,
  type CodexConfigProvider,
  type ImportCodexConfigProviderInput,
  type ImportedCodexConfigProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse, TomlError } from "smol-toml";

import * as ServerSettings from "../serverSettings.ts";

/** A `[model_providers.*]` entry as written, credentials included: it never leaves this module. */
interface CodexConfigEntry {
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
const parseCodexConfigEntries = (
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

const toListing = (entry: CodexConfigEntry): CodexConfigProvider => ({
  name: entry.name,
  ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
  ...(entry.wireApi === undefined ? {} : { wireApi: entry.wireApi }),
  headerNames: [...new Set([...Object.keys(entry.httpHeaders), ...entry.envHeaderNames])],
  ...(entry.envKey === undefined ? {} : { envKey: entry.envKey }),
  hasExperimentalBearerToken: entry.bearerToken !== undefined,
});

const decodeRelay = Schema.decodeUnknownOption(CodexRelay);
const decodeHeader = Schema.decodeUnknownOption(CodexRelayHeader);

const fail = (reason: CodexConfigImportError["reason"], detail: string) =>
  new CodexConfigImportError({ reason, detail });

/**
 * What the relay form would hold for an entry. A header value from the file is a credential as far
 * as we can tell, so it is kept as a sensitive header; a value held in an environment variable, or
 * a name the relay does not allow, is reported instead of imported.
 */
const relayFromCodexConfigEntry = Effect.fn("CodexConfigImport.relayFromEntry")(function* (
  entry: CodexConfigEntry,
) {
  if (entry.wireApi !== undefined && entry.wireApi !== "responses") {
    return yield* fail(
      "unsupported_wire_api",
      `Codex can only use wire_api "responses"; this provider uses "${entry.wireApi}".`,
    );
  }
  if (entry.baseUrl === undefined) {
    return yield* fail("missing_base_url", "This provider has no base_url.");
  }
  const headers: Array<CodexRelayHeader> = [];
  const skipped: Array<string> = [...entry.envHeaderNames];
  for (const [name, value] of Object.entries(entry.httpHeaders)) {
    const header = decodeHeader({ name, value, sensitive: true });
    const taken = headers.some((kept) => kept.name.toLowerCase() === name.toLowerCase());
    if (Option.isNone(header) || taken) skipped.push(name);
    else headers.push(header.value);
  }
  const apiKey =
    entry.bearerToken !== undefined
      ? entry.bearerToken
      : entry.envKey !== undefined
        ? { provider: "environment", reference: entry.envKey }
        : undefined;
  const relay = decodeRelay({
    baseUrl: entry.baseUrl,
    ...(apiKey === undefined ? {} : { apiKey }),
    headers,
  });
  if (Option.isNone(relay)) {
    return yield* fail("invalid_base_url", "This provider's base_url is not usable.");
  }
  return {
    relay: relay.value,
    credential:
      entry.bearerToken !== undefined
        ? ("saved" as const)
        : entry.envKey !== undefined
          ? ("environment" as const)
          : ("none" as const),
    skippedHeaderNames: skipped,
  };
});

/** Reads the Codex config of the machine this server runs on, never the browser's. */
export class CodexConfigImport extends Context.Service<
  CodexConfigImport,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<CodexConfigProvider>, CodexConfigImportError>;
    readonly import: (
      input: ImportCodexConfigProviderInput,
    ) => Effect.Effect<ImportedCodexConfigProvider, CodexConfigImportError>;
  }
>()("t3/provider/CodexConfigImport") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const configuredHome = yield* Config.String("CODEX_HOME").pipe(Effect.option);
  const codexHome = Option.filter(configuredHome, (value) => value.trim() !== "").pipe(
    Option.getOrElse(() => path.join(homeDirectory, ".codex")),
  );
  const configPath = path.join(codexHome, "config.toml");

  const readEntries = Effect.fn("CodexConfigImport.read")(function* () {
    const source = yield* fs
      .readFileString(configPath)
      .pipe(
        Effect.mapError((error) =>
          error.reason._tag === "NotFound"
            ? fail("file_not_found", "There is no Codex config.toml on this computer.")
            : fail("unreadable", "The Codex config.toml on this computer could not be read."),
        ),
      );
    return yield* parseCodexConfigEntries(source);
  });

  const list = Effect.fn("CodexConfigImport.list")(function* () {
    return (yield* readEntries()).map(toListing);
  });

  const importProvider = Effect.fn("CodexConfigImport.import")(function* (
    input: ImportCodexConfigProviderInput,
  ) {
    const entry = (yield* readEntries()).find((candidate) => candidate.name === input.name);
    if (entry === undefined) {
      return yield* fail("provider_not_found", "That provider is not in the Codex config.");
    }
    const { relay, credential, skippedHeaderNames } = yield* relayFromCodexConfigEntry(entry);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => fail("save_failed", "Couldn't read this environment's settings.")),
    );
    if (Object.hasOwn(settings.providerInstances, input.instanceId)) {
      return yield* fail("instance_exists", "An agent with that id already exists.");
    }
    // The key goes in with the instance: the settings save moves it into the secret store and
    // keeps only the placeholder, so no later step holds it.
    yield* serverSettings
      .updateProviderInstance({
        operation: "create",
        instanceId: input.instanceId,
        instance: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: input.displayName ?? entry.name,
          config: { setupMode: "existing", relay },
        },
      })
      .pipe(Effect.mapError(() => fail("save_failed", "Couldn't save the new agent.")));
    return { instanceId: input.instanceId, credential, skippedHeaderNames };
  });

  return CodexConfigImport.of({ list, import: importProvider });
});

export const layer = Layer.effect(CodexConfigImport, make);
