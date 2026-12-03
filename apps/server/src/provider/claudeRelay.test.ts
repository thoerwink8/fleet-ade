import { ClaudeSettings, type ClaudeRelay } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applyClaudeRelay,
  classifyClaudeRelaySendFailure,
  claudeRelayContinuationSuffix,
} from "./claudeRelay.ts";

const decodeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const relayOf = (input: Record<string, unknown> = {}): ClaudeRelay => {
  const relay = decodeSettings({
    relay: { baseUrl: "https://relay.example.com/", apiKey: "relay-key-value", ...input },
  }).relay;
  if (relay === undefined) throw new Error("relay did not decode");
  return relay;
};

describe("applyClaudeRelay", () => {
  it("changes nothing without a relay", () => {
    const environment = { ANTHROPIC_API_KEY: "sk-official", PATH: "/bin" };
    expect(applyClaudeRelay(undefined, environment)).toBe(environment);
  });

  it("puts the address and the key in the environment, the key as a bearer token", () => {
    const environment = applyClaudeRelay(relayOf(), { PATH: "/bin" });
    expect(environment.ANTHROPIC_BASE_URL).toBe("https://relay.example.com");
    expect(environment.ANTHROPIC_AUTH_TOKEN).toBe("relay-key-value");
    expect(environment.ANTHROPIC_API_KEY).toBeUndefined();
    expect(environment.PATH).toBe("/bin");
  });

  it("keeps the user's settings files out of the routing, without forcing permission mode back to default", () => {
    const environment = applyClaudeRelay(relayOf({ apiKey: "relay-key-value" }), {});
    expect(environment.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    expect(environment).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
  });

  it("clears every inherited login, key, and cloud-provider switch that could win over the relay", () => {
    const conflicting = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_WORKSPACE_ID",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_VERTEX_PROJECT_ID",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "AWS_BEARER_TOKEN_BEDROCK",
    ];
    const environment = applyClaudeRelay(relayOf(), {
      ...Object.fromEntries(conflicting.map((name) => [name, "official-value"])),
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "relay-sonnet",
      CLAUDE_CONFIG_DIR: "/home/user/.claude",
    });
    // The relay's own token replaces the inherited one; the value check below covers it.
    for (const name of conflicting.filter((name) => name !== "ANTHROPIC_AUTH_TOKEN")) {
      expect(environment, name).not.toHaveProperty(name);
    }
    expect(JSON.stringify(environment)).not.toContain("official-value");
    expect(environment.ANTHROPIC_BASE_URL).toBe("https://relay.example.com");
    // The user's own model mapping and config directory are not routing.
    expect(environment.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("relay-sonnet");
    expect(environment.CLAUDE_CONFIG_DIR).toBe("/home/user/.claude");
  });

  it("matches inherited names the way Windows does, ignoring case", () => {
    const environment = applyClaudeRelay(relayOf(), { Anthropic_Api_Key: "official-value" });
    expect(JSON.stringify(environment)).not.toContain("official-value");
  });

  it("never passes on an inherited token in place of the relay key", () => {
    const environment = applyClaudeRelay(relayOf(), { ANTHROPIC_AUTH_TOKEN: "inherited" });
    expect(environment.ANTHROPIC_AUTH_TOKEN).toBe("relay-key-value");
  });
});

describe("claudeRelayContinuationSuffix", () => {
  it("keeps a thread from resuming through another relay", () => {
    expect(claudeRelayContinuationSuffix(undefined)).toBe("");
    expect(claudeRelayContinuationSuffix(relayOf())).not.toBe(
      claudeRelayContinuationSuffix(relayOf({ baseUrl: "https://other.example.com" })),
    );
  });
});

describe("classifyClaudeRelaySendFailure", () => {
  it.each([
    ["401", 401, false, null, "key_rejected"],
    ["403", 403, false, null, "forbidden"],
    ["404", 404, false, null, "not_found"],
    ["429", 429, false, null, "rate_limited"],
    ["529", 529, false, null, "server_error"],
    ["a status wins over the auth flag", 403, true, null, "forbidden"],
    ["not signed in, no status", null, true, "Not logged in · Please run /login", "key_rejected"],
    ["timeout", null, false, "Request timed out", "timeout"],
    [
      "refused",
      null,
      false,
      "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
      "connection",
    ],
  ] as const)("reads %s as the check does", (_name, status, authFailure, text, expected) => {
    expect(classifyClaudeRelaySendFailure({ status, authFailure, text })).toBe(expected);
  });
});
