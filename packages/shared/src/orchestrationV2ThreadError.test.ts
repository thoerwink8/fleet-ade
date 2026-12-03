import { describe, expect, it } from "@effect/vitest";

import { ProviderInstanceId, type OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import { threadErrorSummary } from "./orchestrationV2ThreadError.ts";

const relayFailure: OrchestrationV2ProviderFailure = {
  class: "auth_error",
  message: "The compatible endpoint rejected the API key (HTTP 401).",
  code: "httpConnectionFailed",
  retryable: false,
  relay: { reason: "key_rejected", instanceId: ProviderInstanceId.make("relay_work") },
};

describe("threadErrorSummary relay failure", () => {
  it("passes the endpoint's reason and instance on to the thread", () => {
    expect(threadErrorSummary(relayFailure, null).lastErrorRelay).toEqual(relayFailure.relay);
  });

  it("drops it when the session reports a different, newer error", () => {
    expect(threadErrorSummary(relayFailure, "The agent exited.").lastErrorRelay).toBeNull();
  });

  it("has none for a failure that is not the endpoint's", () => {
    const { relay: _relay, ...plain } = relayFailure;
    expect(threadErrorSummary(plain, null).lastErrorRelay).toBeNull();
  });
});
