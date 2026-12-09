import { isSecretReference, settingsSecretLiteral, type CodexRelay } from "@t3tools/contracts";

/** Codex stores this id in rollouts and needs it unchanged to resume, so it never varies per instance. */
export const CODEX_RELAY_PROVIDER_ID = "t3_relay";
export const CODEX_RELAY_API_KEY_ENV = "T3_RELAY_API_KEY";
/**
 * The key a relay sends: the one typed in, else the value of the environment variable it names
 * (looked up in the launch environment first, then the server's own). Undefined when neither is set.
 */
const resolveRelayApiKey = (
  relay: Pick<CodexRelay, "apiKey" | "apiKeyEnv">,
  environment: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
): string | undefined => {
  const typed = settingsSecretLiteral(relay.apiKey);
  if (typed !== "") return typed;
  if (relay.apiKeyEnv === undefined) return undefined;
  const fromEnvironment = environment[relay.apiKeyEnv]?.trim();
  return fromEnvironment || inherited[relay.apiKeyEnv]?.trim() || undefined;
};

/** The relay with its environment key read into `apiKey`, for code that sends the key itself. */
export const withResolvedRelayApiKey = (
  relay: CodexRelay,
  environment: NodeJS.ProcessEnv,
): CodexRelay => {
  const key = resolveRelayApiKey(relay, environment);
  return key === undefined || settingsSecretLiteral(relay.apiKey) !== ""
    ? relay
    : { ...relay, apiKey: key };
};

export const relayKeySourceError = (relay: Pick<CodexRelay, "apiKey">): string | undefined =>
  isSecretReference(relay.apiKey)
    ? "The relay key cannot come from a secret provider yet; enter the key itself."
    : undefined;

const RELAY_ENV_PREFIX = "T3_RELAY_";
const relayHeaderEnv = (index: number) => `${RELAY_ENV_PREFIX}HEADER_${index}`;

export interface CodexRelaySpawn {
  /** `-c key=value` pairs for `codex`, `codex app-server`, and `codex exec` alike. */
  readonly configArgs: ReadonlyArray<string>;
  readonly environment: NodeJS.ProcessEnv;
}

// A basic TOML string is a JSON string once control characters, which the contract rejects, are out.
const tomlString = (value: string) => JSON.stringify(value);

const setting = (key: string, tomlValue: string): ReadonlyArray<string> => [
  "-c",
  `${key}=${tomlValue}`,
];

const isOverridden = (name: string) =>
  name.toUpperCase().startsWith("OPENAI_") || name.toUpperCase().startsWith(RELAY_ENV_PREFIX);

/**
 * Every Codex launch for a relay instance goes through here. Secrets travel only in the child's
 * environment; the argv names their variables. Put `configArgs` after the user's launch args: a
 * later `-c` wins. `inherited` is what `extendEnv` would merge back, so OPENAI variables there
 * must be set to undefined rather than left out.
 */
export function applyCodexRelay(
  relay: CodexRelay | undefined,
  environment: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
): CodexRelaySpawn {
  if (relay === undefined) return { configArgs: [], environment };

  const apiKey = resolveRelayApiKey(relay, environment, inherited) ?? "";
  const next: NodeJS.ProcessEnv = { ...environment };
  for (const name of new Set([...Object.keys(inherited), ...Object.keys(environment)])) {
    if (isOverridden(name)) next[name] = undefined;
  }

  const key = (suffix: string) => `model_providers.${CODEX_RELAY_PROVIDER_ID}.${suffix}`;
  const configArgs: Array<string> = [
    ...setting("model_provider", tomlString(CODEX_RELAY_PROVIDER_ID)),
    ...setting(key("name"), tomlString(CODEX_RELAY_PROVIDER_ID)),
    ...setting(key("base_url"), tomlString(relay.baseUrl)),
    ...setting(key("wire_api"), tomlString("responses")),
    ...setting(key("requires_openai_auth"), "false"),
  ];

  if (apiKey !== "") {
    configArgs.push(...setting(key("env_key"), tomlString(CODEX_RELAY_API_KEY_ENV)));
    next[CODEX_RELAY_API_KEY_ENV] = apiKey;
  }

  relay.headers.forEach((header, index) => {
    if (header.value === "") return;
    if (!header.sensitive) {
      configArgs.push(...setting(key(`http_headers.${header.name}`), tomlString(header.value)));
      return;
    }
    const variable = relayHeaderEnv(index);
    configArgs.push(...setting(key(`env_http_headers.${header.name}`), tomlString(variable)));
    next[variable] = header.value;
  });

  configArgs.push(
    ...setting(
      "shell_environment_policy.exclude",
      JSON.stringify(["OPENAI_*", `${RELAY_ENV_PREFIX}*`]),
    ),
  );
  return { configArgs, environment: next };
}

export interface CodexRouting {
  readonly relay?: CodexRelay | undefined;
  /** A `[model_providers.<name>]` entry of the Codex config, picked by name. */
  readonly modelProvider?: string | undefined;
}

/**
 * The one place every Codex launch (app-server, probes, `codex exec`) gets its routing from:
 * the relay of an instance, or a provider of the Codex config picked by name. The two never
 * combine; a relay wins if both somehow arrive. A named provider keeps the environment as it is:
 * its `env_key` is read by Codex itself.
 */
export function applyCodexRouting(
  routing: CodexRouting,
  environment: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
): CodexRelaySpawn {
  if (routing.relay !== undefined) return applyCodexRelay(routing.relay, environment, inherited);
  const name = routing.modelProvider?.trim() ?? "";
  if (name === "") return { configArgs: [], environment };
  return { configArgs: setting("model_provider", tomlString(name)), environment };
}

/** Appended to the home-based continuation key: a thread started through one relay is not resumable through another. */
export const codexRelayContinuationSuffix = (
  relay: CodexRelay | undefined,
  modelProvider?: string,
): string =>
  relay !== undefined
    ? `:relay:${relay.baseUrl}`
    : modelProvider?.trim()
      ? `:provider:${modelProvider.trim()}`
      : "";
