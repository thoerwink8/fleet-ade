import { describe, expect, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts";

import { providerBillsBySubscription } from "./providerBilling.ts";

const provider = (driver: string, auth: Record<string, unknown>) =>
  ({ driver, auth }) as unknown as Pick<ServerProvider, "driver" | "auth">;
const signedIn = (type: string | undefined) => ({
  status: "authenticated",
  ...(type === undefined ? {} : { type }),
});

describe("providerBillsBySubscription", () => {
  // The auth.type values are the ones each provider's status code writes.
  it.each([
    ["codex", "chatgpt", true],
    ["codex", "apiKey", false],
    ["codex", "amazonBedrock", false],
    ["codex", "relay", false],
    ["claudeAgent", "max", true],
    ["claudeAgent", "pro", true],
    ["claudeAgent", "team", true],
    ["claudeAgent", "claude_max_20x_subscription", true],
    ["claudeAgent", "enterprise", false],
    ["claudeAgent", "apiKey", false],
    ["claudeAgent", "bedrock", false],
    ["claudeAgent", "customEndpoint", false],
    ["grok", "cached_token", true],
    ["grok", "api_key", false],
    ["antigravity", "oauth-personal", true],
    ["antigravity", "oauth-business", false],
    ["antigravity", "gemini-api-key", false],
    ["antigravity", "agent-platform", false],
  ])("%s with auth type %s is subscription: %s", (driver, type, expected) => {
    expect(providerBillsBySubscription(provider(driver, signedIn(type)))).toBe(expected);
  });

  it("treats a login it cannot read as not subscription", () => {
    expect(providerBillsBySubscription(undefined)).toBe(false);
    expect(providerBillsBySubscription(provider("codex", signedIn(undefined)))).toBe(false);
    expect(
      providerBillsBySubscription(provider("codex", { status: "unknown", type: "chatgpt" })),
    ).toBe(false);
    expect(
      providerBillsBySubscription(
        provider("codex", { status: "unauthenticated", type: "chatgpt" }),
      ),
    ).toBe(false);
  });

  it("never counts an ACP agent, whose snapshot carries no billing type", () => {
    expect(providerBillsBySubscription(provider("acpRegistry", { status: "unknown" }))).toBe(false);
    expect(providerBillsBySubscription(provider("acpRegistry", signedIn("oauth")))).toBe(false);
  });
});
