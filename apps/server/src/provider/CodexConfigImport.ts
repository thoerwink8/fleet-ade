import { CodexConfigProvider } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

const scalar = (value: string): string | undefined => {
  const match = value.trim().match(/^(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^#\s]+))/);
  return match?.[1] ?? match?.[2] ?? match?.[3];
};

export const parseCodexConfigProviders = (text: string): ReadonlyArray<CodexConfigProvider> => {
  const entries = new Map<string, Record<string, unknown>>();
  let current: Record<string, unknown> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const table = line.match(/^\[model_providers\.([A-Za-z0-9_-]+)\]$/);
    if (table) {
      current = {};
      entries.set(table[1]!, current);
      continue;
    }
    if (!current) continue;
    const field = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (!field) continue;
    const key = field[1]!;
    if (key === "http_headers") {
      const names = [...field[2]!.matchAll(/(?:"|'?)([A-Za-z0-9_-]+)(?:"|'?)\s*=/g)].flatMap((m) =>
        m[1] ? [m[1]] : [],
      );
      current.headerNames = names;
    } else if (["base_url", "wire_api", "env_key", "experimental_bearer_token"].includes(key)) {
      const value = scalar(field[2]!);
      if (value !== undefined) current[key] = value;
    }
  }
  return [...entries].map(([name, value]) => ({
    name,
    ...(typeof value.base_url === "string" ? { baseUrl: value.base_url } : {}),
    ...(typeof value.wire_api === "string" ? { wireApi: value.wire_api } : {}),
    headerNames: Array.isArray(value.headerNames) ? (value.headerNames as string[]) : [],
    ...(typeof value.env_key === "string" ? { envKey: value.env_key } : {}),
    hasExperimentalBearerToken:
      typeof value.experimental_bearer_token === "string" &&
      value.experimental_bearer_token.length > 0,
  }));
};

export class CodexConfigImport extends Context.Service<
  CodexConfigImport,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<CodexConfigProvider>>;
  }
>()("t3/provider/CodexConfigImport") {}

export const layer = Layer.effect(
  CodexConfigImport,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const list = Effect.fn("CodexConfigImport.list")(function* () {
      const home = process.env.HOME ?? process.env.USERPROFILE;
      if (!home) return [];
      const text = yield* fs
        .readFileString(path.join(home, ".codex", "config.toml"))
        .pipe(Effect.orElseSucceed(() => ""));
      return parseCodexConfigProviders(text);
    });
    return CodexConfigImport.of({ list });
  }),
);
