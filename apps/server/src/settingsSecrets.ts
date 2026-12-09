import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  CodexRelay,
  ProviderInstanceEnvironmentVariableName,
  type ProviderInstanceConfig,
  type ServerSettings,
  SETTINGS_SECRET_PLACEHOLDER,
  type SettingsSecretValue,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  isSecretReference,
  secretSettingsFields,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { acpRegistryClient } from "@t3tools/provider-acp-registry/client";
import { grokClient } from "@t3tools/provider-grok/client";
import {
  readSecretFieldValues,
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  sourceControlHostSecretName,
  writeSecretFieldValues,
} from "./sourceControl/sourceControlHostSecrets.ts";

export const SECRET_REDACTED = SETTINGS_SECRET_PLACEHOLDER;

const providerSecretFields = new Map([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
  ...[grokClient, acpRegistryClient].map(
    (definition) =>
      [definition.driverKind, secretSettingsFields(definition.settingsSchema)] as const,
  ),
]);
const usageLimitSecretFields = secretSettingsFields(UsageLimitSourceConfig);
const textGeneratorSecretFields = secretSettingsFields(TextGeneratorConfig);
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

export interface SettingsSecret {
  readonly secretName: string;
  readonly kind: "field" | "environment";
  readonly value: string;
  readonly redacted: boolean;
  readonly sensitive: boolean;
  readonly providerInstanceId?: string;
  readonly environmentVariable?: string;
}

type SecretValue = Pick<SettingsSecret, "value" | "redacted">;
type SecretSlotName = (field: string, serverHost: string | null) => string;
type SecretFieldsMapper = (
  fields: Readonly<Record<string, unknown>>,
  secretFields: ReadonlyArray<string>,
  name: SecretSlotName,
) => Record<string, unknown>;
type ProviderEnvironment = NonNullable<ProviderInstanceConfig["environment"]>;
type SecretLeafMapper = (value: unknown, secretName: string) => unknown;

const providerConfigSecretName = (
  instanceId: string,
  driver: string,
  field: string,
  serverHost: string | null,
) =>
  `provider-config-${encode(instanceId)}-${encode(driver)}-${encode(field)}` +
  (serverHost === null ? "" : `-${encode(serverHost)}`);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const environmentReferenceName = (key: unknown): string | undefined =>
  isPlainRecord(key) && key.provider === "environment" && typeof key.reference === "string"
    ? key.reference
    : undefined;
const isEnvironmentVariableName = Schema.is(ProviderInstanceEnvironmentVariableName);
const decodeRelayUrl = Schema.decodeUnknownOption(CodexRelay.fields.baseUrl);

export const relayCredentialAddressError = (relay: unknown, saved: unknown): string | undefined => {
  if (!isPlainRecord(relay)) return undefined;
  const usesSavedCredential =
    relay.apiKey === SECRET_REDACTED ||
    (Array.isArray(relay.headers) &&
      relay.headers.some(
        (header: unknown) =>
          isPlainRecord(header) && header.sensitive === true && header.value === SECRET_REDACTED,
      ));
  if (!usesSavedCredential) return undefined;
  const address = Option.getOrUndefined(decodeRelayUrl(relay.baseUrl));
  if (
    address !== undefined &&
    isPlainRecord(saved) &&
    address === Option.getOrUndefined(decodeRelayUrl(saved.baseUrl))
  )
    return undefined;
  return "Enter the key and sensitive header values again for this relay address.";
};

/**
 * A relay can name an environment variable of the server's computer for its key, but only the
 * Codex config import may write that name. A client's relay keeps one only unchanged: the same
 * variable and the same address as saved. Otherwise a client could send any variable's value,
 * or the saved one, to an address of its choosing.
 */
export const relayKeyEnvError = (relay: unknown, saved: unknown): string | undefined => {
  if (!isPlainRecord(relay)) return undefined;
  // The reference an earlier build saved for an env_key names a variable just as well, and the
  // file reader turns it into one: a client gets it no more freely than `apiKeyEnv` itself.
  const named = relay.apiKeyEnv ?? environmentReferenceName(relay.apiKey);
  if (named === undefined) return undefined;
  if (
    isPlainRecord(saved) &&
    (saved.apiKeyEnv ?? environmentReferenceName(saved.apiKey)) === named &&
    Option.getOrUndefined(decodeRelayUrl(relay.baseUrl)) !== undefined &&
    Option.getOrUndefined(decodeRelayUrl(relay.baseUrl)) ===
      Option.getOrUndefined(decodeRelayUrl(saved.baseUrl))
  )
    return undefined;
  return "The relay key cannot come from an environment variable here; enter the key itself.";
};

/**
 * Settings saved by an earlier build kept an imported `env_key` as a reference to a secret
 * provider named `environment`, which does not exist. Only that shape becomes the variable name
 * it always meant; any other reference is left as it is.
 */
export const migrateEnvironmentKeyReference = (relay: unknown): unknown => {
  if (!isPlainRecord(relay)) return relay;
  const key = relay.apiKey;
  if (
    !isPlainRecord(key) ||
    key.provider !== "environment" ||
    typeof key.reference !== "string" ||
    relay.apiKeyEnv !== undefined ||
    !isEnvironmentVariableName(key.reference)
  )
    return relay;
  const { apiKey: _drop, ...rest } = relay;
  return { ...rest, apiKeyEnv: key.reference };
};

// Both drivers keep a `relay` object in their config, and its credentials are stored the same way.
const RELAY_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

export const instanceRelay = (instance: ProviderInstanceConfig | undefined) =>
  instance !== undefined && RELAY_DRIVERS.has(instance.driver) && isPlainRecord(instance.config)
    ? instance.config.relay
    : undefined;

/**
 * A relay keeps its key and each sensitive header value inside the `relay` object, so the
 * top-level secret fields never see them. A header is named by its lowercased name: reordering
 * the list keeps its secret, and renaming it is a new credential.
 */
function mapRelaySecrets(
  driver: string,
  config: Record<string, unknown>,
  slotName: (slot: string) => string,
  mapLeaf: SecretLeafMapper,
): Record<string, unknown> {
  const relay = config.relay;
  if (!RELAY_DRIVERS.has(driver) || !isPlainRecord(relay)) return config;
  const next = { ...relay };
  if ("apiKey" in next) next.apiKey = mapLeaf(next.apiKey, slotName("relay.apiKey"));
  if (Array.isArray(next.headers)) {
    next.headers = next.headers.map((header: unknown) =>
      isPlainRecord(header) &&
      header.sensitive === true &&
      typeof header.name === "string" &&
      "value" in header
        ? {
            ...header,
            value: mapLeaf(header.value, slotName(`relay.header.${header.name.toLowerCase()}`)),
          }
        : header,
    );
  }
  return { ...config, relay: next };
}

export function mapSettingsSecrets(
  settings: ServerSettings,
  map: (secret: SettingsSecret) => SecretValue,
): ServerSettings {
  const mapFields: SecretFieldsMapper = (fields, secretFields, name) => {
    const next = { ...fields };
    for (const field of secretFields) {
      if (!(field in next) || isSecretReference(next[field])) continue;
      next[field] = writeSecretFieldValues(
        next[field],
        readSecretFieldValues(next[field]).map(([serverHost, value]) => {
          const result = map({
            secretName: name(field, serverHost),
            kind: "field",
            value,
            redacted: value === SECRET_REDACTED,
            sensitive: true,
          });
          return [serverHost, result.redacted ? SECRET_REDACTED : result.value] as const;
        }),
      );
    }
    return next;
  };

  const mapLeaf: SecretLeafMapper = (value, secretName) => {
    if (typeof value !== "string") return value;
    const result = map({
      secretName,
      kind: "field",
      value,
      redacted: value === SECRET_REDACTED,
      sensitive: true,
    });
    return result.redacted ? SECRET_REDACTED : result.value;
  };

  return mapSecretFieldGroups(settings, mapFields, mapLeaf, (instanceId, environment) =>
    environment.map((variable) => {
      const { valueRedacted: _omit, ...rest } = variable;
      // A secret reference is not itself secret; storage sees the value cleared.
      const reference = typeof variable.value === "string" ? undefined : variable.value;
      const result = map({
        secretName: `provider-env-${encode(instanceId)}-${encode(variable.name)}`,
        kind: "environment",
        value: typeof variable.value === "string" ? variable.value : "",
        redacted: reference === undefined && variable.valueRedacted === true,
        sensitive: variable.sensitive,
        providerInstanceId: instanceId,
        environmentVariable: variable.name,
      });
      if (reference !== undefined) return { ...rest, value: reference };
      return {
        ...rest,
        value: result.value,
        ...(result.redacted ? { valueRedacted: true } : {}),
      };
    }),
  );
}

/**
 * Maps each value a secret field holds, literal or reference, with the secret name of its slot.
 * Provider environment variables are left as they are.
 */
export function mapSettingsSecretValues(
  settings: ServerSettings,
  map: (value: SettingsSecretValue, secretName: string) => SettingsSecretValue,
): ServerSettings {
  const mapValue = (value: unknown, secretName: string) =>
    typeof value === "string" || isSecretReference(value) ? map(value, secretName) : value;
  return mapSecretFieldGroups(
    settings,
    (fields, secretFields, name) => {
      const next = { ...fields };
      for (const field of secretFields) {
        if (!(field in next)) continue;
        const value = next[field];
        next[field] =
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          !isSecretReference(value)
            ? Object.fromEntries(
                Object.entries(value).map(([serverHost, entry]) => [
                  serverHost,
                  mapValue(entry, name(field, serverHost.trim().toLowerCase())),
                ]),
              )
            : mapValue(value, name(field, null));
      }
      return next;
    },
    mapValue,
  );
}

function mapSecretFieldGroups(
  settings: ServerSettings,
  mapFields: SecretFieldsMapper,
  mapLeaf: SecretLeafMapper,
  mapEnvironment: (instanceId: string, environment: ProviderEnvironment) => ProviderEnvironment = (
    _instanceId,
    environment,
  ) => environment,
): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => {
      const config = instance.config;
      return [
        instanceId,
        {
          ...instance,
          ...(config !== null && typeof config === "object" && !Array.isArray(config)
            ? {
                config: mapRelaySecrets(
                  instance.driver,
                  mapFields(
                    config as Record<string, unknown>,
                    providerSecretFields.get(instance.driver) ?? [],
                    (field, serverHost) =>
                      providerConfigSecretName(instanceId, instance.driver, field, serverHost),
                  ),
                  (slot) => providerConfigSecretName(instanceId, instance.driver, slot, null),
                  mapLeaf,
                ),
              }
            : {}),
          ...(instance.environment
            ? { environment: mapEnvironment(instanceId, instance.environment) }
            : {}),
        },
      ];
    }),
  );

  const sourceControlHosts = Object.fromEntries(
    Object.entries(settings.sourceControlHosts).map(([kind, fields]) => [
      kind,
      mapFields(fields, SOURCE_CONTROL_HOST_SECRET_FIELDS.get(kind) ?? [], (field, serverHost) =>
        sourceControlHostSecretName({ kind, field, serverHost }),
      ),
    ]),
  ) as ServerSettings["sourceControlHosts"];

  const usageLimitSources = Object.fromEntries(
    Object.entries(settings.usageLimitSources).map(([id, source]) => [
      id,
      mapFields(
        source,
        usageLimitSecretFields,
        (field, serverHost) =>
          `usage-limit-source-${encode(id)}` +
          (field === "managementKey" && serverHost === null
            ? ""
            : `-${encode(field)}${serverHost === null ? "" : `-${encode(serverHost)}`}`),
      ),
    ]),
  ) as ServerSettings["usageLimitSources"];

  const textGenerators = Object.fromEntries(
    Object.entries(settings.textGenerators).map(([id, generator]) => [
      id,
      mapFields(
        generator,
        textGeneratorSecretFields,
        (field, serverHost) =>
          `text-generator-${encode(id)}-${encode(field)}` +
          (serverHost === null ? "" : `-${encode(serverHost)}`),
      ),
    ]),
  ) as ServerSettings["textGenerators"];

  return {
    ...settings,
    providerInstances,
    sourceControlHosts,
    usageLimitSources,
    textGenerators,
  };
}

/**
 * `next` with every secret reference to a secret provider that `current` has and `next` dropped
 * unset: a credential field becomes empty, and a provider variable holding one is removed.
 */
export function withoutRemovedSecretProviderReferences(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const removed = new Set(
    Object.keys(current.secretProviders).filter((id) => !Object.hasOwn(next.secretProviders, id)),
  );
  if (removed.size === 0) return next;
  const isRemoved = (value: unknown) => isSecretReference(value) && removed.has(value.provider);
  const fields = mapSettingsSecretValues(next, (value) => (isRemoved(value) ? "" : value));
  return {
    ...fields,
    providerInstances: Object.fromEntries(
      Object.entries(fields.providerInstances).map(([instanceId, instance]) => [
        instanceId,
        instance.environment?.some((variable) => isRemoved(variable.value))
          ? {
              ...instance,
              environment: instance.environment.filter((variable) => !isRemoved(variable.value)),
            }
          : instance,
      ]),
    ),
  };
}
