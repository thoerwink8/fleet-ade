import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexConfigImport from "./CodexConfigImport.ts";
import { relayKeySourceError } from "./codexRelay.ts";

const TOKEN = "sk-live-do-not-leak-123";
const INSTANCE = ProviderInstanceId.make("codex_imported");
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const relayKeySecretName = (id: string) =>
  `provider-config-${encode(id)}-${encode("codex")}-${encode("relay.apiKey")}`;

const settingsLayer = () =>
  ServerSettings.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-codex-import-test-" })),
    ),
  );

const serviceLayer = (env: Record<string, string>) =>
  CodexConfigImport.layer.pipe(
    Layer.provideMerge(settingsLayer()),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

type Provided =
  | CodexConfigImport.CodexConfigImport
  | ServerSettings.ServerSettingsService
  | ServerSecretStore.ServerSecretStore
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope;

/** A fresh CODEX_HOME holding `config` (or no config.toml at all), then `use` against the service. */
const withConfig = <A, E>(
  config: string | undefined,
  use: (home: string) => Effect.Effect<A, E, Provided>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-home-" });
    if (config !== undefined) yield* fs.writeFileString(path.join(home, "config.toml"), config);
    return yield* use(home).pipe(Effect.provide(serviceLayer({ CODEX_HOME: home })));
  });

const list = Effect.gen(function* () {
  return yield* (yield* CodexConfigImport.CodexConfigImport).list();
});
const importProvider = (name: string, instanceId = INSTANCE) =>
  Effect.gen(function* () {
    return yield* (yield* CodexConfigImport.CodexConfigImport).import({ name, instanceId });
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("CodexConfigImport", (it) => {
  it.effect("lists several providers with their fields and no credential value", () =>
    withConfig(
      `[model_providers.one]
base_url = "https://one.test/v1"
env_key = "ONE_KEY"
wire_api = "chat"
http_headers = { X-Trace = "x" }
experimental_bearer_token = "${TOKEN}"

[model_providers.two]
base_url = "https://two.test"
`,
      () =>
        Effect.gen(function* () {
          const providers = yield* list;
          expect(providers).toEqual([
            {
              name: "one",
              baseUrl: "https://one.test/v1",
              envKey: "ONE_KEY",
              wireApi: "chat",
              headerNames: ["X-Trace"],
              hasExperimentalBearerToken: true,
            },
            {
              name: "two",
              baseUrl: "https://two.test",
              headerNames: [],
              hasExperimentalBearerToken: false,
            },
          ]);
          expect(JSON.stringify(providers)).not.toContain(TOKEN);
        }),
    ),
  );

  it.effect("does not carry a later table's keys into the previous provider", () =>
    withConfig(
      `[model_providers.x]
base_url = "https://x.test"

[profiles.y]
env_key = "NO"
experimental_bearer_token = "no"
`,
      () =>
        Effect.gen(function* () {
          expect(yield* list).toEqual([
            {
              name: "x",
              baseUrl: "https://x.test",
              headerNames: [],
              hasExperimentalBearerToken: false,
            },
          ]);
        }),
    ),
  );

  it.effect("reads a quoted table name, a trailing comment, and sub-table headers", () =>
    withConfig(
      `[model_providers."my.prov"]
base_url = "https://dots.test"

[model_providers.x] # the relay
base_url = "https://x.test"

[model_providers.x.http_headers]
X-One = "1"

[model_providers.x.env_http_headers]
X-Two = "TWO_ENV"
`,
      () =>
        Effect.gen(function* () {
          const providers = yield* list;
          expect(providers.map(({ name }) => name)).toEqual(["my.prov", "x"]);
          expect(providers[1]).toMatchObject({
            baseUrl: "https://x.test",
            headerNames: ["X-One", "X-Two"],
          });
        }),
    ),
  );

  it.effect("sees a multi-line bearer token without exposing it", () =>
    withConfig(
      `[model_providers.x]
base_url = "https://x.test"
experimental_bearer_token = """
${TOKEN}
"""
`,
      () =>
        Effect.gen(function* () {
          const providers = yield* list;
          expect(providers[0]?.hasExperimentalBearerToken).toBe(true);
          expect(JSON.stringify(providers)).not.toContain(TOKEN);
        }),
    ),
  );

  it.effect("lists the providers of the home the agent runs with, not the server's", () =>
    withConfig(
      `[model_providers.server_default]
base_url = "https://a.test/v1"
`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const agentHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-agent-home-" });
          yield* fs.writeFileString(
            path.join(agentHome, "config.toml"),
            `[model_providers.agent_own]
base_url = "https://b.test/v1"
`,
          );
          const settings = yield* ServerSettings.ServerSettingsService;
          const agent = ProviderInstanceId.make("codex_agent_home");
          yield* settings.updateProviderInstance({
            operation: "create",
            instanceId: agent,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { setupMode: "existing", homePath: agentHome },
            },
          });
          const service = yield* CodexConfigImport.CodexConfigImport;
          expect((yield* service.list()).map((entry) => entry.name)).toEqual(["server_default"]);
          expect((yield* service.list({ instanceId: agent })).map((entry) => entry.name)).toEqual([
            "agent_own",
          ]);
          // An agent that has no home of its own reads the server's.
          const plain = ProviderInstanceId.make("codex_plain_home");
          yield* settings.updateProviderInstance({
            operation: "create",
            instanceId: plain,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { setupMode: "existing" },
            },
          });
          expect((yield* service.list({ instanceId: plain })).map((entry) => entry.name)).toEqual([
            "server_default",
          ]);
        }),
    ),
  );

  it.effect("reads the default Codex, which no settings file holds until it is changed", () =>
    withConfig(
      `[model_providers.server_default]
base_url = "https://a.test/v1"
`,
      () =>
        Effect.gen(function* () {
          const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
          expect(Object.keys(settings.providerInstances)).not.toContain("codex");
          const service = yield* CodexConfigImport.CodexConfigImport;
          const listed = yield* service.list({ instanceId: ProviderInstanceId.make("codex") });
          expect(listed.map((entry) => entry.name)).toEqual(["server_default"]);
          // Another driver's default id is not a Codex agent.
          const failure = yield* Effect.flip(
            service.list({ instanceId: ProviderInstanceId.make("claudeAgent") }),
          );
          expect(failure.reason).toBe("instance_not_found");
        }),
    ),
  );

  it.effect("says so when the agent asked about is not a Codex agent that exists", () =>
    withConfig("", () =>
      Effect.gen(function* () {
        const service = yield* CodexConfigImport.CodexConfigImport;
        const failure = yield* Effect.flip(
          service.list({ instanceId: ProviderInstanceId.make("nobody") }),
        );
        expect(failure.reason).toBe("instance_not_found");
      }),
    ),
  );

  it.effect("lists a provider that has only a name", () =>
    withConfig(`[model_providers.bare]\n`, () =>
      Effect.gen(function* () {
        expect(yield* list).toEqual([
          { name: "bare", headerNames: [], hasExperimentalBearerToken: false },
        ]);
      }),
    ),
  );

  it.effect("lists nothing for a config without model_providers", () =>
    withConfig(`model = "gpt-5"\n`, () =>
      Effect.gen(function* () {
        expect(yield* list).toEqual([]);
      }),
    ),
  );

  it.effect("tells a missing file, an unreadable one, and broken TOML apart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missing = yield* withConfig(undefined, () => Effect.flip(list));
      expect(missing).toMatchObject({ reason: "file_not_found" });

      const unreadable = yield* withConfig(undefined, (home) =>
        fs.makeDirectory(path.join(home, "config.toml")).pipe(Effect.andThen(Effect.flip(list))),
      );
      expect(unreadable).toMatchObject({ reason: "unreadable" });

      const broken = yield* withConfig(
        `[model_providers.x]\nexperimental_bearer_token = "${TOKEN}"\nbase_url = \n`,
        () => Effect.flip(list),
      );
      expect(broken).toMatchObject({ reason: "invalid_toml" });
      expect(broken.detail).toMatch(/line 3/);
      expect(JSON.stringify(broken)).not.toContain(TOKEN);
    }),
  );

  it.effect("reads CODEX_HOME when set and the home directory's .codex otherwise", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fromEnv = yield* withConfig(`[model_providers.from_env]\n`, () => list);
      expect(fromEnv.map(({ name }) => name)).toEqual(["from_env"]);

      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-user-home-" });
      yield* fs.makeDirectory(path.join(home, ".codex"));
      yield* fs.writeFileString(
        path.join(home, ".codex", "config.toml"),
        `[model_providers.from_home]\n`,
      );
      const fromHome = yield* list.pipe(
        Effect.provide(serviceLayer({})),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      expect(fromHome.map(({ name }) => name)).toEqual(["from_home"]);
    }),
  );

  it.effect("saves the bearer token in the secret store and returns none of it", () =>
    withConfig(
      `[model_providers.relay]
base_url = "https://relay.test/v1/"
experimental_bearer_token = "${TOKEN}"
`,
      () =>
        Effect.gen(function* () {
          const logs: Array<string> = [];
          const logger = Logger.make(({ message }) => {
            logs.push(JSON.stringify(message));
          });
          const result = yield* importProvider("relay").pipe(
            Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          );
          expect(result).toEqual({
            instanceId: INSTANCE,
            credential: "saved",
            skippedHeaderNames: [],
          });
          expect(JSON.stringify(result)).not.toContain(TOKEN);
          expect(logs.join("\n")).not.toContain(TOKEN);

          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const onDisk = yield* fs.readFileString(config.settingsPath);
          expect(onDisk).not.toContain(TOKEN);
          expect(onDisk).toContain("https://relay.test/v1");
          const stored = yield* (yield* ServerSecretStore.ServerSecretStore).get(
            relayKeySecretName(INSTANCE),
          );
          expect(new TextDecoder().decode(Option.getOrThrow(stored))).toBe(TOKEN);
        }),
    ),
  );

  it.effect("keeps only the variable name when the provider names an env_key", () =>
    withConfig(
      `[model_providers.relay]\nbase_url = "https://relay.test/v1"\nenv_key = "RELAY_KEY"\n`,
      () =>
        Effect.gen(function* () {
          const result = yield* importProvider("relay");
          expect(result.credential).toBe("environment");
          const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
          const saved = settings.providerInstances[INSTANCE]?.config as Record<string, any>;
          const relay = saved.relay;
          // The name of a variable on this computer, not a reference into a secret provider: the
          // driver refuses every secret reference, which left the imported agent unable to start.
          // What the driver checks before it starts the agent.
          expect(relayKeySourceError(relay)).toBeUndefined();
          expect(relay.apiKeyEnv).toBe("RELAY_KEY");
          expect(relay.apiKey).toBeUndefined();
        }),
    ),
  );

  it.effect("imports literal headers as sensitive and reports the ones it cannot carry", () =>
    withConfig(
      `[model_providers.relay]
base_url = "https://relay.test/v1"
http_headers = { X-Team = "t1", Authorization = "Bearer nope" }
env_http_headers = { X-Env = "SOME_ENV" }
`,
      () =>
        Effect.gen(function* () {
          const result = yield* importProvider("relay");
          expect(result.credential).toBe("none");
          expect([...result.skippedHeaderNames].sort()).toEqual(["Authorization", "X-Env"]);
          const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
          expect(settings.providerInstances[INSTANCE]?.config).toMatchObject({
            relay: { headers: [{ name: "X-Team", value: "t1", sensitive: true }] },
          });
        }),
    ),
  );

  it.effect("refuses what cannot become a working instance and saves nothing", () =>
    withConfig(
      `[model_providers.chat]
base_url = "https://chat.test/v1"
wire_api = "chat"

[model_providers.bare]

[model_providers.badurl]
base_url = "ftp://nope.test"
experimental_bearer_token = "${TOKEN}"
`,
      () =>
        Effect.gen(function* () {
          const reasons = yield* Effect.forEach(["chat", "bare", "badurl", "ghost"], (name) =>
            importProvider(name).pipe(Effect.flip),
          );
          expect(reasons.map(({ reason }) => reason)).toEqual([
            "unsupported_wire_api",
            "missing_base_url",
            "invalid_base_url",
            "provider_not_found",
          ]);
          expect(JSON.stringify(reasons)).not.toContain(TOKEN);
          const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
          expect(Object.keys(settings.providerInstances)).toEqual([]);
        }),
    ),
  );

  it.effect("does not overwrite an agent that already has the id", () =>
    withConfig(`[model_providers.relay]\nbase_url = "https://relay.test/v1"\n`, () =>
      Effect.gen(function* () {
        yield* importProvider("relay");
        const error = yield* importProvider("relay").pipe(Effect.flip);
        expect(error.reason).toBe("instance_exists");
      }),
    ),
  );

  it.effect("fails with the file's own reason when there is no config", () =>
    withConfig(undefined, () =>
      importProvider("relay").pipe(
        Effect.flip,
        Effect.map((error) => expect(error.reason).toBe("file_not_found")),
      ),
    ),
  );
});
