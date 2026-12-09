import * as NodeAssert from "node:assert/strict";

import { CodexSettings, type CodexRelay } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { codexAppServerArgs } from "./codexLaunchArgs.ts";
import {
  CODEX_RELAY_API_KEY_ENV,
  CODEX_RELAY_PROVIDER_ID,
  applyCodexRelay,
  applyCodexRouting,
  codexRelayContinuationSuffix,
} from "./codexRelay.ts";

const decodeSettings = Schema.decodeUnknownSync(CodexSettings);
const relayOf = (input: Record<string, unknown>): CodexRelay => {
  const relay = decodeSettings({
    relay: { baseUrl: "https://relay.example.com/v1", ...input },
  }).relay;
  if (relay === undefined) throw new Error("relay did not decode");
  return relay;
};

const valueOf = (args: ReadonlyArray<string>, key: string): string | undefined => {
  const prefix = `${key}=`;
  const index = args.findIndex((arg, at) => args[at - 1] === "-c" && arg.startsWith(prefix));
  return index === -1 ? undefined : args[index]!.slice(prefix.length);
};
const provider = (key: string) => `model_providers.${CODEX_RELAY_PROVIDER_ID}.${key}`;

describe("applyCodexRelay", () => {
  it("changes nothing without a relay", () => {
    const environment = { OPENAI_API_KEY: "sk-official", PATH: "/bin" };
    const spawn = applyCodexRelay(undefined, environment, {});
    NodeAssert.deepStrictEqual(spawn.configArgs, []);
    NodeAssert.strictEqual(spawn.environment, environment);
  });

  it("selects the relay provider with the fixed protocol and no OpenAI login", () => {
    const { configArgs } = applyCodexRelay(relayOf({}), {}, {});
    expect(valueOf(configArgs, "model_provider")).toBe('"t3_relay"');
    expect(valueOf(configArgs, provider("name"))).toBe('"t3_relay"');
    expect(valueOf(configArgs, provider("base_url"))).toBe('"https://relay.example.com/v1"');
    expect(valueOf(configArgs, provider("wire_api"))).toBe('"responses"');
    expect(valueOf(configArgs, provider("requires_openai_auth"))).toBe("false");
    expect(valueOf(configArgs, provider("env_key"))).toBeUndefined();
  });

  it("passes secrets only through the environment", () => {
    const relay = relayOf({
      apiKey: "relay-key-value",
      headers: [
        { name: "x-api-key", value: "header-secret-value", sensitive: true },
        { name: "x-openai-actor-authorization", value: "actor-secret-value", sensitive: true },
        { name: "x-team", value: "blue" },
      ],
    });
    const { configArgs, environment } = applyCodexRelay(relay, { PATH: "/bin" }, {});
    const argv = JSON.stringify(configArgs);
    expect(argv).not.toContain("relay-key-value");
    expect(argv).not.toContain("header-secret-value");
    expect(argv).not.toContain("actor-secret-value");
    expect(environment[CODEX_RELAY_API_KEY_ENV]).toBe("relay-key-value");
    expect(valueOf(configArgs, provider("env_key"))).toBe(`"${CODEX_RELAY_API_KEY_ENV}"`);
    const keyVariable = JSON.parse(valueOf(configArgs, provider("env_http_headers.x-api-key"))!);
    const actorVariable = JSON.parse(
      valueOf(configArgs, provider("env_http_headers.x-openai-actor-authorization"))!,
    );
    expect(keyVariable).not.toBe(actorVariable);
    expect(environment[keyVariable]).toBe("header-secret-value");
    expect(environment[actorVariable]).toBe("actor-secret-value");
    expect(valueOf(configArgs, provider("http_headers.x-team"))).toBe('"blue"');
    expect(valueOf(configArgs, provider("http_headers.x-api-key"))).toBeUndefined();
    expect(valueOf(configArgs, provider("env_http_headers.x-team"))).toBeUndefined();
    expect(environment.PATH).toBe("/bin");
  });

  it("escapes header values into a TOML string that decodes to the original", () => {
    const value = "a\"b,c{d}e\\f#g'h=i é";
    const { configArgs } = applyCodexRelay(
      relayOf({ headers: [{ name: "x-team", value }] }),
      {},
      {},
    );
    const encoded = valueOf(configArgs, provider("http_headers.x-team"))!;
    expect(encoded.startsWith('"') && encoded.endsWith('"')).toBe(true);
    expect(JSON.parse(encoded)).toBe(value);
  });

  it("leaves a header with no value out", () => {
    const { configArgs, environment } = applyCodexRelay(
      relayOf({
        apiKey: "",
        headers: [
          { name: "x-empty", value: "" },
          { name: "x-secret-empty", value: "", sensitive: true },
        ],
      }),
      {},
      {},
    );
    expect(valueOf(configArgs, provider("http_headers.x-empty"))).toBeUndefined();
    expect(valueOf(configArgs, provider("env_http_headers.x-secret-empty"))).toBeUndefined();
    expect(valueOf(configArgs, provider("env_key"))).toBeUndefined();
    expect(Object.keys(environment).some((name) => name.startsWith("T3_RELAY_"))).toBe(false);
  });

  it("keeps the secrets out of the agent's shell", () => {
    const { configArgs } = applyCodexRelay(relayOf({ apiKey: "relay-key-value" }), {}, {});
    const excluded = JSON.parse(valueOf(configArgs, "shell_environment_policy.exclude")!);
    expect(excluded).toEqual(expect.arrayContaining(["OPENAI_*", "T3_RELAY_*"]));
  });

  it("removes OPENAI variables from the child, whether the host or the instance set them", () => {
    const { environment } = applyCodexRelay(
      relayOf({}),
      { OPENAI_BASE_URL: "https://api.openai.com/v1", openai_org_id: "org", PATH: "/bin" },
      { OPENAI_API_KEY: "sk-official", HOME: "/home/user" },
    );
    expect(environment).toHaveProperty("OPENAI_API_KEY", undefined);
    expect(environment).toHaveProperty("OPENAI_BASE_URL", undefined);
    expect(environment).toHaveProperty("openai_org_id", undefined);
    expect(environment.PATH).toBe("/bin");
    expect(environment).not.toHaveProperty("HOME");
  });

  it("does not let an inherited relay variable stand in for a missing key", () => {
    const { environment } = applyCodexRelay(
      relayOf({}),
      { T3_RELAY_API_KEY: "stale" },
      { T3_RELAY_HEADER_0: "stale" },
    );
    expect(environment).toHaveProperty("T3_RELAY_API_KEY", undefined);
    expect(environment).toHaveProperty("T3_RELAY_HEADER_0", undefined);
  });

  it("puts the relay after the user's launch arguments so it wins", () => {
    const { configArgs } = applyCodexRelay(relayOf({}), {}, {});
    const args = codexAppServerArgs(String.raw`-c model_provider=\"openai\"`, configArgs);
    expect(args.lastIndexOf('model_provider="openai"')).toBeLessThan(
      args.lastIndexOf('model_provider="t3_relay"'),
    );
    expect(args.slice(0, 3)).toEqual(["app-server", "-c", "thread_unload_delay_secs=0"]);
  });
});

describe("codexRelayContinuationSuffix", () => {
  it("names the normalized base URL, and nothing without a relay", () => {
    expect(codexRelayContinuationSuffix(undefined)).toBe("");
    expect(
      codexRelayContinuationSuffix(relayOf({ baseUrl: "https://Relay.example.com/v1/" })),
    ).toBe(":relay:https://relay.example.com/v1");
  });
});

describe("applyCodexRelay with a key held in an environment variable", () => {
  it("sends the variable's value as the key, from the launch environment or the server's own", () => {
    const relay = relayOf({ apiKeyEnv: "HOSTED_KEY_VAR" });
    const fromLaunch = applyCodexRelay(relay, { HOSTED_KEY_VAR: "launch-value" }, {});
    expect(fromLaunch.environment[CODEX_RELAY_API_KEY_ENV]).toBe("launch-value");
    expect(valueOf(fromLaunch.configArgs, provider("env_key"))).toBe(
      JSON.stringify(CODEX_RELAY_API_KEY_ENV),
    );
    const fromServer = applyCodexRelay(relay, {}, { HOSTED_KEY_VAR: "server-value" });
    expect(fromServer.environment[CODEX_RELAY_API_KEY_ENV]).toBe("server-value");
    expect(JSON.stringify(fromServer.configArgs)).not.toContain("server-value");
  });

  it("reads the variable before the OpenAI variables are cleared", () => {
    const { environment } = applyCodexRelay(
      relayOf({ apiKeyEnv: "OPENAI_API_KEY" }),
      { OPENAI_API_KEY: "named-by-the-relay" },
      {},
    );
    expect(environment[CODEX_RELAY_API_KEY_ENV]).toBe("named-by-the-relay");
    expect(environment.OPENAI_API_KEY).toBeUndefined();
  });

  it("prefers a typed-in key, and sends no key when the variable is not set", () => {
    const typed = applyCodexRelay(
      relayOf({ apiKey: "typed-value", apiKeyEnv: "HOSTED_KEY_VAR" }),
      { HOSTED_KEY_VAR: "launch-value" },
      {},
    );
    expect(typed.environment[CODEX_RELAY_API_KEY_ENV]).toBe("typed-value");
    const unset = applyCodexRelay(relayOf({ apiKeyEnv: "HOSTED_KEY_VAR" }), {}, {});
    expect(unset.environment[CODEX_RELAY_API_KEY_ENV]).toBeUndefined();
    expect(valueOf(unset.configArgs, provider("env_key"))).toBeUndefined();
  });
});

describe("applyCodexRouting", () => {
  it("changes nothing with neither a relay nor a provider name", () => {
    const environment = { OPENAI_API_KEY: "sk-official" };
    for (const routing of [{}, { modelProvider: "" }, { modelProvider: "  " }]) {
      const spawn = applyCodexRouting(routing, environment, {});
      NodeAssert.deepStrictEqual(spawn.configArgs, []);
      NodeAssert.strictEqual(spawn.environment, environment);
    }
  });

  it("selects a provider of the Codex config by name and leaves the environment alone", () => {
    const environment = { OPENAI_API_KEY: "sk-official", HOSTED_KEY_VAR: "hosted-value" };
    const spawn = applyCodexRouting({ modelProvider: "hosted" }, environment, {});
    NodeAssert.deepStrictEqual(spawn.configArgs, ["-c", 'model_provider="hosted"']);
    NodeAssert.strictEqual(spawn.environment, environment);
  });

  it("quotes a name that is not a plain word", () => {
    const { configArgs } = applyCodexRouting({ modelProvider: 'odd"name' }, {}, {});
    NodeAssert.deepStrictEqual(configArgs, ["-c", 'model_provider="odd\\"name"']);
  });

  it("uses the relay when both arrive", () => {
    const { configArgs } = applyCodexRouting(
      { relay: relayOf({}), modelProvider: "hosted" },
      {},
      {},
    );
    expect(valueOf(configArgs, "model_provider")).toBe('"t3_relay"');
  });

  it("keeps threads of different providers apart", () => {
    expect(codexRelayContinuationSuffix(undefined, "a")).not.toBe(
      codexRelayContinuationSuffix(undefined, "b"),
    );
    expect(codexRelayContinuationSuffix(undefined, "")).toBe("");
  });
});
