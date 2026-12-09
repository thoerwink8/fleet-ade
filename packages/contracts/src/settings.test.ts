import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import { fillCommandAssistRows } from "./commandAssist.ts";
import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClaudeSettings,
  CodexSettings,
  BUILTIN_COMMANDER_INSTRUCTIONS,
  DEFAULT_CLIENT_SETTINGS,
  migrateClientSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  requiredScopesForProjectMutation,
  resolveAutoResumeLimitedThreads,
  withAutoResumeLimitedThreads,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  ServerSettingsError,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);
const encodeCodexSettings = Schema.encodeSync(CodexSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

const serverSettingsErrorJson = Schema.toCodecJson(ServerSettingsError);
const encodeServerSettingsError = Schema.encodeSync(serverSettingsErrorJson);
const decodeServerSettingsError = Schema.decodeUnknownSync(serverSettingsErrorJson);
const LegacyServerSettingsWriteFailureReason = Schema.Literals(["permission_denied"]);
class LegacyServerSettingsError extends Schema.TaggedError<LegacyServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: Schema.String,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
const decodeLegacyServerSettingsError = Schema.decodeSync(
  Schema.fromJsonString(Schema.toCodecJson(LegacyServerSettingsError)),
);
describe("retired client settings", () => {
  it("decodes stored client settings that still carry the delete confirmation switch", () => {
    for (const confirmThreadDelete of [true, false]) {
      const decoded = decodeClientSettings({ confirmThreadDelete, confirmThreadArchive: true });
      expect(decoded).not.toHaveProperty("confirmThreadDelete");
      expect(decoded.confirmThreadArchive).toBe(true);
    }
  });

  it("decodes stored client settings that still name the old sidebar switches", () => {
    const decoded = decodeClientSettings({
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: false,
    });
    expect(decoded).not.toHaveProperty("boringSidebarEnabled");
    expect(decoded).not.toHaveProperty("boringSidebarMultilineRows");
    expect(decoded.notificationMode).toBe("off");
  });

  it("ignores retired desktop update keys", () => {
    const decoded = decodeClientSettings({
      updateChannel: "nightly",
      updateChannelConfiguredByUser: true,
    });
    expect(decoded).not.toHaveProperty("updateChannel");
    expect(decoded).not.toHaveProperty("updateChannelConfiguredByUser");
    expect(decoded.notificationMode).toBe("off");
  });

  it("decodes server settings that still carry the removed default theme", () => {
    const decoded = decodeServerSettings({
      defaultTheme: "nightfall",
      defaultThemeSetAt: "2026-10-01T00:00:00.000Z",
    });
    expect(decoded).not.toHaveProperty("defaultTheme");
    expect(decoded).not.toHaveProperty("defaultThemeSetAt");
  });

  it("ignores a stored self-update key", () => {
    const decoded = decodeServerSettings({
      serverSelfUpdate: "boot-service",
      selfUpdate: true,
    });
    expect(decoded).not.toHaveProperty("serverSelfUpdate");
    expect(decoded).not.toHaveProperty("selfUpdate");
    expect(decoded.continueThreadsAfterServerUpdate).toBe(true);
  });
});

describe("branch name prefix default", () => {
  it("defaults to the product prefix when nothing is stored", () => {
    expect(decodeServerSettings({}).branchNamePrefix).toBe("fleet");
    expect(DEFAULT_SERVER_SETTINGS.branchNamePrefix).toBe("fleet");
  });

  it("keeps a prefix a user already stored, including the old t3 and an empty one", () => {
    expect(decodeServerSettings({ branchNamePrefix: "t3" }).branchNamePrefix).toBe("t3");
    expect(decodeServerSettings({ branchNamePrefix: "" }).branchNamePrefix).toBe("");
    expect(decodeServerSettings({ branchNamePrefix: "mine" }).branchNamePrefix).toBe("mine");
  });
});

describe("storage cleanup settings", () => {
  it("turns merged-worktree cleanup on when nothing is stored and leaves other rules off", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: true,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("reads a missing worktreeOnMerge key as on and an explicit false as off", () => {
    expect(decodeServerSettings({ storageCleanup: {} }).storageCleanup.worktreeOnMerge).toBe(true);
    expect(
      decodeServerSettings({ storageCleanup: { logsAfterDays: 30 } }).storageCleanup
        .worktreeOnMerge,
    ).toBe(true);
    expect(
      decodeServerSettings({ storageCleanup: { worktreeOnMerge: false } }).storageCleanup
        .worktreeOnMerge,
    ).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.storageCleanup.worktreeOnMerge).toBe(true);
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettingsError write failures", () => {
  it("round-trips known reasons and keeps the path out of the message", () => {
    for (const reason of ["permission_denied", "disk_full", "write_failed"] as const) {
      const path = "/private/home/settings.json";
      const decoded = decodeServerSettingsError(
        encodeServerSettingsError(
          new ServerSettingsError({
            settingsPath: path,
            operation: "write-file",
            reason,
            detail: `${path}: EACCES`,
            cause: new Error("EACCES"),
          }),
        ),
      );
      expect(decoded.reason).toBe(reason);
      expect(decoded.detail).toBe(`${path}: EACCES`);
      expect(decoded.settingsPath).toBe(path);
      expect(decoded.message).toBe(`Server settings write-file failed (${reason}).`);
      expect(decoded.message).not.toContain(path);
    }
  });

  it("decodes an unknown reason as absent and preserves the diagnostic detail", () => {
    const decoded = decodeServerSettingsError({
      _tag: "ServerSettingsError",
      settingsPath: "/private/home/settings.json",
      operation: "write-file",
      reason: "added_by_a_newer_server",
      detail: "/private/home/settings.json: EIO",
    });
    expect(decoded.reason).toBeUndefined();
    expect(decoded.detail).toBe("/private/home/settings.json: EIO");
    expect(decoded.message).toBe("Server settings write-file failed.");
  });

  it("lets a legacy client decode a newer write failure without its reason", () => {
    const encoded = JSON.stringify(
      encodeServerSettingsError(
        new ServerSettingsError({
          settingsPath: "/private/home/settings.json",
          operation: "write-file",
          reason:
            LegacyServerSettingsWriteFailureReason.literals[0] === "permission_denied"
              ? "disk_full"
              : "permission_denied",
          detail: "/private/home/settings.json: ENOSPC",
        }),
      ),
    );
    const decoded = decodeLegacyServerSettingsError(encoded);
    expect(decoded).toMatchObject({
      _tag: "ServerSettingsError",
      operation: "write-file",
      settingsPath: "/private/home/settings.json",
    });
    expect(decoded).not.toHaveProperty("reason");
    expect(decoded).not.toHaveProperty("detail");
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("Claude relay settings", () => {
  const decodeClaude = Schema.decodeUnknownSync(ClaudeSettings);

  it("takes an address and a key", () => {
    expect(
      decodeClaude({ relay: { baseUrl: "https://relay.example.com/", apiKey: "key" } }).relay,
    ).toEqual({ baseUrl: "https://relay.example.com", apiKey: "key" });
  });

  it.each([
    ["no key", { baseUrl: "https://relay.example.com" }],
    ["an empty key", { baseUrl: "https://relay.example.com", apiKey: "" }],
    ["a blank key", { baseUrl: "https://relay.example.com", apiKey: "   " }],
  ])("rejects a relay with %s, which would fall back to an official login", (_name, relay) => {
    expect(() => decodeClaude({ relay })).toThrow();
  });
});

describe("Codex modelProvider setting", () => {
  it("is empty (the account login) unless a name is saved", () => {
    expect(decodeCodexSettings({}).modelProvider).toBe("");
    expect(decodeCodexSettings({ modelProvider: " mirasim-byok " }).modelProvider).toBe(
      "mirasim-byok",
    );
  });

  it.each([
    ["a dot, which would split the TOML key", "a.b"],
    ["a space", "a b"],
    ["a quote", 'a"b'],
    ["a newline", "a\nb"],
    ["more than 64 characters", "a".repeat(65)],
  ])("rejects a name with %s", (_label, modelProvider) => {
    expect(() => decodeCodexSettings({ modelProvider })).toThrow();
  });

  it("accepts the longest name", () => {
    expect(decodeCodexSettings({ modelProvider: "a".repeat(64) }).modelProvider).toHaveLength(64);
  });
});

describe("Codex relay settings", () => {
  const relay = (overrides: Record<string, unknown> = {}) => ({
    baseUrl: "https://relay.example.com/v1",
    ...overrides,
  });
  const decodeRelay = (overrides?: Record<string, unknown>) =>
    decodeCodexSettings({ relay: relay(overrides) }).relay;

  it("decodes settings saved before the relay existed without one", () => {
    expect(decodeCodexSettings({ setupMode: "existing", homePath: "/tmp/codex" }).relay).toBe(
      undefined,
    );
  });

  it("keeps the relay out of the generated form until the form can edit it", () => {
    expect(
      Schema.resolveAnnotationsKey(CodexSettings.fields.relay)?.providerSettingsForm?.hidden,
    ).toBe(true);
  });

  it.each([
    ["https://relay.example.com/v1/", "https://relay.example.com/v1"],
    ["https://relay.example.com/v1//", "https://relay.example.com/v1"],
    ["  HTTP://Relay.Example.com:80/v1  ", "http://relay.example.com/v1"],
    ["http://127.0.0.1:3425/v1", "http://127.0.0.1:3425/v1"],
    ["https://relay.example.com", "https://relay.example.com"],
  ])("normalizes the base URL %s", (input, expected) => {
    expect(decodeRelay({ baseUrl: input })?.baseUrl).toBe(expected);
  });

  it.each([
    "ftp://relay.example.com/v1",
    "relay.example.com/v1",
    "https://user@relay.example.com/v1",
    "https://user:pass@relay.example.com/v1",
    "https://relay.example.com/v1?key=1",
    "https://relay.example.com/v1?",
    "https://relay.example.com/v1#frag",
    "https://relay.example.com/v1#",
    "",
  ])("rejects the base URL %j", (baseUrl) => {
    expect(() => decodeRelay({ baseUrl })).toThrow();
  });

  it("round-trips a normalized relay through encode", () => {
    const decoded = decodeCodexSettings({
      relay: relay({
        apiKey: "sk-example",
        headers: [{ name: "x-team", value: "blue", sensitive: false }],
      }),
    });
    expect(decodeCodexSettings(encodeCodexSettings(decoded)).relay).toEqual(decoded.relay);
  });

  it("defaults headers to none and sensitive to false", () => {
    expect(decodeRelay()?.headers).toEqual([]);
    expect(decodeRelay({ headers: [{ name: "x-team", value: "blue" }] })?.headers).toEqual([
      { name: "x-team", value: "blue", sensitive: false },
    ]);
  });

  it.each(["authorization", "Authorization", "HOST", "content-length", "Content-Type"])(
    "rejects the reserved header name %s",
    (name) => {
      expect(() => decodeRelay({ headers: [{ name, value: "x" }] })).toThrow();
    },
  );

  it.each(['x"y', "x,y", "x{y}", "x\ny", "x y", "x.y", "x=y", "x[y]", "", "x:y", "xé"])(
    "rejects the header name %j",
    (name) => {
      expect(() => decodeRelay({ headers: [{ name, value: "x" }] })).toThrow();
    },
  );

  it.each(["x-api-key", "X_Custom-1", "x-openai-actor-authorization"])(
    "accepts the header name %s",
    (name) => {
      expect(decodeRelay({ headers: [{ name, value: "x" }] })?.headers[0]?.name).toBe(name);
    },
  );

  it.each(["a\nb", "a\rb", "a\0b", "a\u007fb", "a\u001bb"])(
    "rejects the header value %j that could split a header or break TOML",
    (value) => {
      expect(() => decodeRelay({ headers: [{ name: "x-team", value }] })).toThrow();
    },
  );

  it("keeps quotes, commas, braces, and backslashes in a header value for the launcher to escape", () => {
    const value = "a\"b,c{d}e\\f#g'h";
    expect(decodeRelay({ headers: [{ name: "x-team", value }] })?.headers[0]?.value).toBe(value);
  });

  it("rejects the same header name twice, whatever its case", () => {
    expect(() =>
      decodeRelay({
        headers: [
          { name: "X-Team", value: "a" },
          { name: "x-team", value: "b", sensitive: true },
        ],
      }),
    ).toThrow();
  });

  it("holds headers, names, values, and the URL to their limits", () => {
    const header = (name: string, value = "x") => ({ name, value });
    const headers = (count: number) =>
      Array.from({ length: count }, (_, index) => header(`x-h${index}`));
    expect(decodeRelay({ headers: headers(32) })?.headers).toHaveLength(32);
    expect(() => decodeRelay({ headers: headers(33) })).toThrow();
    expect(decodeRelay({ headers: [header("x".repeat(128))] })?.headers).toHaveLength(1);
    expect(() => decodeRelay({ headers: [header("x".repeat(129))] })).toThrow();
    expect(decodeRelay({ headers: [header("x-a", "v".repeat(4096))] })?.headers).toHaveLength(1);
    expect(() => decodeRelay({ headers: [header("x-a", "v".repeat(4097))] })).toThrow();
    const url = (length: number) => `https://relay.example.com/${"p".repeat(length - 26)}`;
    expect(decodeRelay({ baseUrl: url(2048) })?.baseUrl).toHaveLength(2048);
    expect(() => decodeRelay({ baseUrl: url(2049) })).toThrow();
  });

  it("accepts a secret reference or the redacted marker as the key", () => {
    const reference = { provider: "vault", reference: "relay-key" };
    expect(decodeRelay({ apiKey: reference })?.apiKey).toEqual(reference);
    expect(decodeRelay({ apiKey: "••••••" })?.apiKey).toBe("••••••");
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });

  it("keeps notification sound on when stored settings omit the switch", () => {
    const decoded = decodeClientSettings({});
    expect(decoded.notificationSoundEnabled).toBe(true);
    expect(
      decodeClientSettings({ notificationMode: "notifications-and-sound" })
        .notificationSoundEnabled,
    ).toBe(true);
    expect(encodeClientSettings(decoded).notificationSoundEnabled).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationSoundEnabled");
  });

  it("round-trips a muted notification sound", () => {
    const settings = decodeClientSettings({ notificationSoundEnabled: false });
    expect(settings.notificationSoundEnabled).toBe(false);
    expect(encodeClientSettings(settings).notificationSoundEnabled).toBe(false);
    expect(
      decodeClientSettingsPatch({ notificationSoundEnabled: false }).notificationSoundEnabled,
    ).toBe(false);
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("ClientSettings close window behavior", () => {
  it("keeps running in the tray when existing settings omit it", () => {
    expect(decodeClientSettings({}).closeWindowBehavior).toBe("tray");
    expect(decodeClientSettings({ confirmQuit: "hold" }).closeWindowBehavior).toBe("tray");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("closeWindowBehavior");
  });

  it("round-trips the quit choice", () => {
    const settings = decodeClientSettings({ closeWindowBehavior: "quit" });

    expect(settings.closeWindowBehavior).toBe("quit");
    expect(encodeClientSettings(settings).closeWindowBehavior).toBe("quit");
    expect(decodeClientSettingsPatch({ closeWindowBehavior: "quit" }).closeWindowBehavior).toBe(
      "quit",
    );
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const grok = ProviderDriverKind.make("grok");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: grok, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    // A driver this build does not register stays off, even when the stored row says enabled.
    for (const driver of ["cursor", "opencode", "pi", "fx", "kiro", "muse", "ollama"]) {
      expect(
        resolveProviderInstanceEnabled({
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          config: { enabled: true },
        }),
      ).toBe(false);
    }
    expect(
      resolveProviderInstanceEnabled({
        driver: ProviderDriverKind.make("acpRegistry"),
        config: {},
      }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: {} })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: grok, config: { enabled: true } })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings autoArchiveAfterDays", () => {
  it("defaults a missing key to 14 days, and reads an explicit null or a bad value as off", () => {
    expect(decodeServerSettings({}).autoArchiveAfterDays).toBe(14);
    expect(decodeServerSettings({ autoArchiveAfterDays: null }).autoArchiveAfterDays).toBeNull();
    expect(DEFAULT_SERVER_SETTINGS.autoArchiveAfterDays).toBe(14);
    for (const stored of [1, 14, 365]) {
      expect(decodeServerSettings({ autoArchiveAfterDays: stored }).autoArchiveAfterDays).toBe(
        stored,
      );
    }
    for (const stored of [0, -1, 0.5, 14.5, 366, 1e9, "14", true, {}, []]) {
      expect(
        decodeServerSettings({ autoArchiveAfterDays: stored }).autoArchiveAfterDays,
      ).toBeNull();
    }
  });

  it("refuses a bad value in a patch and accepts null to turn it off", () => {
    expect(decodeServerSettingsPatch({ autoArchiveAfterDays: 14 })).toEqual({
      autoArchiveAfterDays: 14,
    });
    expect(decodeServerSettingsPatch({ autoArchiveAfterDays: null })).toEqual({
      autoArchiveAfterDays: null,
    });
    for (const bad of [0, 14.5, 366]) {
      expect(() => decodeServerSettingsPatch({ autoArchiveAfterDays: bad })).toThrow();
    }
  });
});

describe("ServerSettings environment name", () => {
  it("defaults to empty for settings saved before the name existed and trims a saved one", () => {
    expect(decodeServerSettings({}).environmentName).toBe("");
    expect(decodeServerSettings({ environmentName: "  Studio Mac " }).environmentName).toBe(
      "Studio Mac",
    );
    expect(decodeServerSettingsPatch({ environmentName: "" })).toEqual({ environmentName: "" });
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

it("decodes retired device settings without applying them", () => {
  const settings = decodeServerSettings({
    enableDeviceSupport: true,
    enableAgentDeviceAccess: true,
    deviceOnboardingCompleted: true,
    deviceHosts: [{ kind: "ssh", id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "EAS Simulator" }],
    simlockDeviceHosts: [{ kind: "simlock", id: "sim", label: "Simlock" }],
    simlockDeviceHostsEnabled: true,
  });
  expect(settings.deviceHosts).toEqual([
    { kind: "ssh", id: "mini", label: "Mac mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts).toEqual([{ kind: "eas", id: "eas", label: "EAS Simulator" }]);
  expect(settings.deviceOnboardingCompleted).toBe(true);
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("retired voice input settings", () => {
  it("ignores the voice keys that older builds saved", () => {
    const client = {
      voiceMicrophone: "mic-1",
      voiceMicrophones: [{ kind: "default" }, { kind: "device", deviceId: "mic-1", label: "USB" }],
      voiceShortcutMode: "hold",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechLanguage: "de",
      speechTranslateToEnglish: true,
      speechCustomWords: [{ term: "Effect", aliases: ["a fact"] }],
      speechSilenceFiltering: false,
      speechRemoveFillerWords: false,
      speechPostProcessingPrompt: { mode: "custom", customInstructions: "Tidy up." },
      speechCorrectionWord: "scratch that",
    };
    const server = {
      cloudSpeechCredentials: { openai: "sk-test", xai: "", openrouter: "" },
      speechModelId: "handy-computer/parakeet-unified-en-0.6b-gguf",
      speechAcceleration: "gpu",
      speechModelUnloadTimeout: "min_15",
      speechProjectCustomWords: [{ term: "Effect", aliases: [] }],
      speechPostProcessingModelSelection: { instanceId: "codex", model: "gpt-6-luna" },
    };
    const projectId = ProjectId.make("project-1");
    const decoded = decodeServerSettings({
      ...server,
      projectSettingsOverrides: {
        [projectId]: {
          speechProjectCustomWords: [{ term: "Vite", aliases: [] }],
          continueThreadsAfterServerUpdate: false,
        },
      },
    });
    for (const key of Object.keys(client)) {
      expect(decodeClientSettings({ ...client, timestampFormat: "24-hour" })).not.toHaveProperty(
        key,
      );
      expect(decodeClientSettingsPatch(client)).not.toHaveProperty(key);
    }
    for (const key of Object.keys(server)) {
      expect(decoded).not.toHaveProperty(key);
      expect(decodeServerSettingsPatch(server)).not.toHaveProperty(key);
    }
    expect(decodeClientSettings({ ...client, timestampFormat: "24-hour" }).timestampFormat).toBe(
      "24-hour",
    );
    // Project entries round-trip keys they do not know, so the stored words stay and are never read.
    expect(decoded.projectSettingsOverrides[projectId]).toEqual({
      speechProjectCustomWords: [{ term: "Vite", aliases: [] }],
      continueThreadsAfterServerUpdate: false,
    });
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("pipeline model candidates", () => {
  it("reads legacy single-model and null storage as ordered lists", () => {
    const decoded = decodeServerSettings({
      pipelineAuthorModel: { provider: "claudeAgent", model: "claude-sonnet-4" },
      pipelineVerifierModel: null,
    });
    expect(decoded.pipelineAuthorModel).toEqual([
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-4" },
    ]);
    expect(decoded.pipelineVerifierModel).toEqual([]);
    // An omitted key is an empty list; a deliberately cleared list round-trips the same way.
    expect(decodeServerSettings({}).pipelineAuthorModel).toEqual([]);
    expect(decodeServerSettingsPatch({ pipelineVerifierModel: [] }).pipelineVerifierModel).toEqual(
      [],
    );
    const patch = decodeServerSettingsPatch({
      pipelineAuthorModel: [{ instanceId: "codex", model: "gpt-6-luna" }],
    });
    expect(patch.pipelineAuthorModel).toEqual([
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
    ]);
  });
});

describe("commander dispatch settings", () => {
  it("defaults the timeout off, keeps the built-in instructions out of storage, and leaves the commander model empty", () => {
    const decoded = decodeServerSettings({});
    expect(decoded.dispatchTimeoutMs).toBeNull();
    expect(decoded.dispatchStopOnTimeout).toBe(false);
    expect(decoded.commanderInstructions).toBe("");
    expect(decoded.dispatchCommanderModelSelection).toBeNull();
    expect(decoded).not.toHaveProperty("dispatchSilenceMs");
    expect(BUILTIN_COMMANDER_INSTRUCTIONS).toContain("时限到了只标超时");
  });

  it("lets a project override only the commander keys it writes", () => {
    const projectId = ProjectId.make("project-commander");
    const decoded = decodeServerSettings({
      dispatchTimeoutMs: 60_000,
      commanderInstructions: "环境守则",
      projectSettingsOverrides: {
        [projectId]: {
          dispatchTimeoutMs: null,
          dispatchStopOnTimeout: true,
          commanderInstructions: "项目守则",
        },
      },
    });
    expect(decoded.projectSettingsOverrides[projectId]).toMatchObject({
      dispatchTimeoutMs: null,
      dispatchStopOnTimeout: true,
      commanderInstructions: "项目守则",
    });
    expect(decoded.projectSettingsOverrides[projectId]).not.toHaveProperty(
      "dispatchCommanderModelSelection",
    );
  });
});

describe("command assist settings", () => {
  it("decodes stored settings that have no assist rows", () => {
    const decoded = decodeServerSettings({
      dispatchCodeModelSelection: null,
      dispatchTimeoutMs: 60_000,
      commanderInstructions: "环境守则",
    });
    expect(decoded.commandAssist.naming).toEqual({ enabled: true, modelSelection: null });
    expect(decoded.commandAssist.activity).toEqual({ enabled: false, modelSelection: null });
    expect(decoded.commandAssist.drift).toEqual({ enabled: false, modelSelection: null });
    expect(decoded.commandAssist.handback).toEqual({ enabled: false, modelSelection: null });
    expect(decoded.commandAssist.speech).toEqual({ enabled: false, modelSelection: null });
    expect(decoded.commandAssist.patrol).toEqual({ enabled: false, modelSelection: null });
    expect(decoded).not.toHaveProperty("commandAssistTimeoutMs");
    expect(decoded.dispatchTimeoutMs).toBe(60_000);
  });

  it("keeps an unknown assist step and lets a project cover one row", () => {
    const projectId = ProjectId.make("project-assist");
    const decoded = decodeServerSettings({
      commandAssist: {
        futureStep: { enabled: true, modelSelection: null },
        drift: { enabled: false, modelSelection: null },
      },
      projectSettingsOverrides: {
        [projectId]: {
          commandAssist: {
            activity: {
              enabled: true,
              modelSelection: { instanceId: "codex", model: "assist-activity" },
            },
          },
        },
      },
    });
    const rows = fillCommandAssistRows(decoded.commandAssist);
    expect(decoded.commandAssist.futureStep).toEqual({ enabled: true, modelSelection: null });
    expect(rows.naming).toEqual({ enabled: true, modelSelection: null });
    expect(rows.drift).toEqual({ enabled: false, modelSelection: null });
    expect(rows.patrol).toEqual({ enabled: false, modelSelection: null });
    expect(decoded.projectSettingsOverrides[projectId]?.commandAssist).toEqual({
      activity: {
        enabled: true,
        modelSelection: { instanceId: "codex", model: "assist-activity" },
      },
    });
    const again = decodeServerSettings(encodeServerSettings(decoded));
    expect(again.commandAssist.futureStep).toEqual({ enabled: true, modelSelection: null });
    expect(again.projectSettingsOverrides[projectId]?.commandAssist?.activity?.enabled).toBe(true);
  });
});

describe("retired snapshot settings", () => {
  it("ignores the snapshot keys that older builds saved", () => {
    const client = {
      snapShotEnabled: true,
      snapShotIncludeAccessibility: false,
      snapShotShortcut: { kind: "modifier-pair", modifier: "control" },
      snapShotPlaySound: false,
      snapShotSound: "camera-shutter",
      snapShotFlash: false,
      snapShotAnimations: false,
    };
    const decoded = decodeClientSettings({ ...client, timestampFormat: "24-hour" });
    for (const key of Object.keys(client)) {
      expect(decoded).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(client)).not.toHaveProperty(key);
    }
    expect(decoded.timestampFormat).toBe("24-hour");
  });
});

describe("ClientSettings follow-up behavior", () => {
  const read = (raw: unknown) => migrateClientSettings(decodeClientSettings(raw));

  it("defaults to queue and marks the default as migrated", () => {
    expect(DEFAULT_CLIENT_SETTINGS.followUpBehavior).toBe("queue");
    expect(DEFAULT_CLIENT_SETTINGS.followUpBehaviorMigrated).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("followUpBehavior");
  });

  it("turns an unmarked saved steer into queue and marks it", () => {
    const migrated = read({ followUpBehavior: "steer", wordWrap: false });
    expect(migrated.followUpBehavior).toBe("queue");
    expect(migrated.followUpBehaviorMigrated).toBe(true);
    expect(migrated.wordWrap).toBe(false);
  });

  it("gives settings without the key queue, and keeps a saved queue", () => {
    expect(read({}).followUpBehavior).toBe("queue");
    expect(read({ wordWrap: false }).followUpBehavior).toBe("queue");
    expect(read({ followUpBehavior: "queue" }).followUpBehavior).toBe("queue");
  });

  it("keeps a steer the user chose after migration", () => {
    const afterChoice = {
      ...read({ followUpBehavior: "steer" }),
      followUpBehavior: "steer" as const,
    };
    expect(migrateClientSettings(decodeClientSettings(afterChoice)).followUpBehavior).toBe("steer");
  });

  it("migrates only once", () => {
    const once = read({ followUpBehavior: "steer" });
    expect(migrateClientSettings(once)).toBe(once);
    expect(migrateClientSettings({ ...once, followUpBehavior: "steer" }).followUpBehavior).toBe(
      "steer",
    );
  });
});

describe("auto-resume after a usage limit", () => {
  it("falls to billing when the setting was never set", () => {
    expect(resolveAutoResumeLimitedThreads(decodeServerSettings({}))).toBe("billing");
    expect(resolveAutoResumeLimitedThreads(DEFAULT_SERVER_SETTINGS)).toBe("billing");
  });

  it("keeps the meaning of a stored on or off", () => {
    expect(
      resolveAutoResumeLimitedThreads(decodeServerSettings({ autoResumeLimitedThreads: true })),
    ).toBe("always");
    expect(
      resolveAutoResumeLimitedThreads(decodeServerSettings({ autoResumeLimitedThreads: false })),
    ).toBe("never");
  });

  it("reads the mode over the old switch, and decodes each mode", () => {
    for (const mode of ["billing", "always", "never"] as const) {
      expect(
        resolveAutoResumeLimitedThreads(
          decodeServerSettings({
            autoResumeLimitedThreads: true,
            autoResumeLimitedThreadsMode: mode,
          }),
        ),
      ).toBe(mode);
    }
  });

  it("rejects a mode it does not know", () => {
    expect(() => decodeServerSettings({ autoResumeLimitedThreadsMode: "sometimes" })).toThrow();
  });

  it("sends shipped clients a boolean they decode, true only for always", () => {
    const encoded = Schema.encodeSync(ServerSettings);
    for (const [mode, legacy] of [
      ["billing", false],
      ["always", true],
      ["never", false],
    ] as const) {
      const wire = encoded(withAutoResumeLimitedThreads(DEFAULT_SERVER_SETTINGS, mode)) as {
        autoResumeLimitedThreads?: unknown;
        autoResumeLimitedThreadsMode?: unknown;
      };
      expect([wire.autoResumeLimitedThreadsMode, wire.autoResumeLimitedThreads]).toEqual([
        mode,
        legacy,
      ]);
    }
  });
});
