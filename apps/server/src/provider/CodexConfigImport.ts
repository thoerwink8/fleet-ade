import {
  CodexConfigProvider,
  ImportedCodexConfigProvider,
  ImportCodexConfigProviderInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as NodeOS from "node:os";
import { parse } from "smol-toml";

const providerTable = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
export const parseCodexConfigProviders = (text: string): ReadonlyArray<CodexConfigProvider> => {
  const root = parse(text) as Record<string, unknown>;
  const models = providerTable(root.model_providers);
  return Object.entries(models).map(([name, raw]) => {
    const value = providerTable(raw);
    const headers = providerTable(value.http_headers);
    const envHeaders = providerTable(value.env_http_headers);
    return {
      name,
      ...(typeof value.base_url === "string" ? { baseUrl: value.base_url } : {}),
      ...(typeof value.wire_api === "string" ? { wireApi: value.wire_api } : {}),
      headerNames: [...new Set([...Object.keys(headers), ...Object.keys(envHeaders)])],
      ...(typeof value.env_key === "string" ? { envKey: value.env_key } : {}),
      hasExperimentalBearerToken:
        typeof value.experimental_bearer_token === "string" &&
        value.experimental_bearer_token.length > 0,
    };
  });
};

export class CodexConfigImport extends Context.Service<
  CodexConfigImport,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<CodexConfigProvider>>;
    readonly import: (
      input: ImportCodexConfigProviderInput,
    ) => Effect.Effect<ImportedCodexConfigProvider>;
  }
>()("t3/provider/CodexConfigImport") {}
export const layer = Layer.effect(
  CodexConfigImport,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configuredHome = yield* Config.String("CODEX_HOME").pipe(Effect.option);
    const home = Option.getOrElse(configuredHome, () => path.join(NodeOS.homedir(), ".codex"));
    const read = Effect.fn("CodexConfigImport.read")(function* () {
      return yield* fs.readFileString(path.join(home, "config.toml"));
    });
    const list = Effect.fn("CodexConfigImport.list")(function* () {
      return parseCodexConfigProviders(yield* read().pipe(Effect.orDie));
    });
    const imp = Effect.fn("CodexConfigImport.import")(function* (
      input: ImportCodexConfigProviderInput,
    ) {
      const provider = (yield* list()).find((entry) => entry.name === input.name);
      if (!provider) return yield* Effect.die(new Error("provider not found"));
      return {
        provider,
        relay: {
          baseUrl: provider.baseUrl ?? "https://invalid.local",
          ...(provider.envKey
            ? { apiKey: { provider: "environment", reference: provider.envKey } }
            : {}),
          headers: provider.headerNames.map((name) => ({ name, value: "", sensitive: true })),
        },
      };
    });
    return CodexConfigImport.of({ list, import: imp });
  }),
);
