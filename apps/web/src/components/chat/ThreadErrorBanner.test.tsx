import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  getThreadErrorBannerVariant,
  isThreadErrorBannerDismissedForSession,
  shouldOfferThreadErrorSignIn,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";

describe("getThreadErrorBannerMessage", () => {
  it("extracts a readable nested message without trimming its whitespace", () => {
    const message =
      "  This model is not supported with a ChatGPT account.\nChoose another model.  ";
    const error = ` \n${JSON.stringify({ error: { message, code: "unsupported_model" } })}\t `;

    expect(getThreadErrorBannerMessage(error)).toBe(message);
  });

  it("keeps the diagnostics when the nested message is blank", () => {
    const error = JSON.stringify({ error: { message: " \n\t ", code: "unsupported_model" } });

    expect(getThreadErrorBannerMessage(error)).toBe(error);
  });
});

describe("getThreadErrorBannerVariant", () => {
  const instanceId = ProviderInstanceId.make("relay_work");

  it("warns for an endpoint's rate limit only, whatever class the failure carries", () => {
    expect(
      getThreadErrorBannerVariant("usage_limit", null, { reason: "rate_limited", instanceId }),
    ).toBe("warning");
    expect(
      getThreadErrorBannerVariant("usage_limit", null, { reason: "key_rejected", instanceId }),
    ).toBe("error");
    expect(getThreadErrorBannerVariant("usage_limit", null, null)).toBe("warning");
  });
});

describe("ThreadErrorBanner", () => {
  it("reappears for different diagnostics with the same headline on the same thread", () => {
    const firstError = JSON.stringify({ error: { message: "Turn failed", code: "first" } });
    const secondError = JSON.stringify({ error: { message: "Turn failed", code: "second" } });
    const dismissedKey = getThreadErrorBannerKey("env:thread-b", firstError);
    dismissThreadErrorBannerForSession(dismissedKey);
    const newErrorKey = getThreadErrorBannerKey("env:thread-b", secondError);

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(newErrorKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-b",
        secondError,
        isThreadErrorBannerDismissedForSession(newErrorKey),
      ),
    ).toBe(true);
  });

  it("reappears when a later run fails with the same error on the same thread", () => {
    const error = "Turn failed";
    const dismissedKey = getThreadErrorBannerKey("env:thread-c", error, "run-a");
    dismissThreadErrorBannerForSession(dismissedKey);
    const laterRunKey = getThreadErrorBannerKey("env:thread-c", error, "run-b");

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(laterRunKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-c",
        error,
        isThreadErrorBannerDismissedForSession(laterRunKey),
      ),
    ).toBe(true);
  });
});

describe("shouldOfferThreadErrorSignIn", () => {
  const claude = (auth: ServerProvider["auth"]): ServerProvider => ({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.1.300",
    status: auth.status === "unauthenticated" ? "error" : "ready",
    auth,
    checkedAt: "2026-11-24T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
  });

  it("leaves the only sign-in button to the bar under the input while the agent is signed out", () => {
    expect(shouldOfferThreadErrorSignIn(claude({ status: "unauthenticated" }))).toBe(false);
    expect(shouldOfferThreadErrorSignIn(claude({ status: "authenticated" }))).toBe(true);
    expect(shouldOfferThreadErrorSignIn(null)).toBe(true);
  });
});
