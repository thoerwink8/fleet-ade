import {
  CodexConfigImportError,
  CodexRelay,
  CodexRelayHeader,
  CodexSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type CodexConfigProvider,
  type ImportCodexConfigProviderInput,
  type ImportedCodexConfigProvider,
  type ListCodexConfigProvidersInput,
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

import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import { parseCodexConfigEntries, type CodexConfigEntry } from "./codexConfigEntries.ts";
import * as ServerSettings from "../serverSettings.ts";

const toListing = (entry: CodexConfigEntry): CodexConfigProvider => ({
  name: entry.name,
  ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
  ...(entry.wireApi === undefined ? {} : { wireApi: entry.wireApi }),
  headerNames: [...new Set([...Object.keys(entry.httpHeaders), ...entry.envHeaderNames])],
  ...(entry.envKey === undefined ? {} : { envKey: entry.envKey }),
  hasExperimentalBearerToken: entry.bearerToken !== undefined,
});

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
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
  // A token written in the file is kept as the key. An `env_key` is the name of a variable on
  // this computer, so only the name is kept and the value is read when Codex starts.
  const relay = decodeRelay({
    baseUrl: entry.baseUrl,
    ...(entry.bearerToken === undefined ? {} : { apiKey: entry.bearerToken }),
    ...(entry.bearerToken === undefined && entry.envKey !== undefined
      ? { apiKeyEnv: entry.envKey }
      : {}),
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
    readonly list: (
      input?: ListCodexConfigProvidersInput,
    ) => Effect.Effect<ReadonlyArray<CodexConfigProvider>, CodexConfigImportError>;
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
  /**
   * The home Codex runs with for an agent, as the status check and the launch see it: its own
   * home path, else a `CODEX_HOME` variable set on the agent, else the server's own, else
   * `~/.codex`. Without an agent, the server's default.
   */
  const homeOf = Effect.fn("CodexConfigImport.homeOf")(function* (instanceId: string | undefined) {
    if (instanceId === undefined) return codexHome;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => fail("unreadable", "Couldn't read this environment's settings.")),
    );
    const instance = Object.hasOwn(settings.providerInstances, instanceId)
      ? settings.providerInstances[ProviderInstanceId.make(instanceId)]
      : // The default Codex is filled in when the server starts and is in no settings file until
        // someone changes it; it still runs with the default settings.
        instanceId === defaultInstanceIdForDriver(CODEX_DRIVER)
        ? { driver: CODEX_DRIVER }
        : undefined;
    if (instance === undefined || instance.driver !== CODEX_DRIVER) {
      return yield* fail("instance_not_found", "There is no Codex agent with that id.");
    }
    const config = Option.getOrUndefined(decodeCodexSettings(instance.config ?? {}));
    const fromEnvironment = (
      ("environment" in instance ? instance.environment : undefined) ?? []
    ).find(
      (variable) =>
        variable.name === "CODEX_HOME" &&
        typeof variable.value === "string" &&
        variable.value.trim() !== "",
    )?.value;
    const homePath =
      config?.homePath.trim() ||
      (typeof fromEnvironment === "string" ? fromEnvironment.trim() : "") ||
      codexHome;
    const layout = yield* resolveCodexHomeLayout({
      ...(config ?? DEFAULT_CODEX_SETTINGS),
      homePath,
    }).pipe(Effect.provideService(Path.Path, path));
    return layout.effectiveHomePath ?? layout.sharedHomePath;
  });

  const readEntries = Effect.fn("CodexConfigImport.read")(function* (instanceId?: string) {
    const configPath = path.join(yield* homeOf(instanceId), "config.toml");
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

  const list = Effect.fn("CodexConfigImport.list")(function* (
    input?: ListCodexConfigProvidersInput,
  ) {
    return (yield* readEntries(input?.instanceId)).map(toListing);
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
      .updateProviderInstance(
        {
          operation: "create",
          instanceId: input.instanceId,
          instance: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            displayName: input.displayName ?? entry.name,
            config: { setupMode: "existing", relay },
          },
        },
        // Only this import may name an environment variable for the key: a client cannot.
        {},
        { allowRelayKeyEnv: true },
      )
      .pipe(Effect.mapError(() => fail("save_failed", "Couldn't save the new agent.")));
    return { instanceId: input.instanceId, credential, skippedHeaderNames };
  });

  return CodexConfigImport.of({ list, import: importProvider });
});

export const layer = Layer.effect(CodexConfigImport, make);
