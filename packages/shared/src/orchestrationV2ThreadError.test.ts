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

describe("threadErrorSummary for an interrupted run", () => {
  const sessionOnly = (sessionError: string | null, runStatus: "interrupted" | "failed" | null) =>
    threadErrorSummary(null, sessionError, runStatus);

  it("reports no error for a session holding only the runtime's placeholder", () => {
    expect(sessionOnly("Provider turn failed.", "interrupted")).toMatchObject({
      lastError: null,
      lastErrorClass: null,
      lastErrorCode: null,
    });
    expect(sessionOnly("Provider runtime failed.", "interrupted").lastError).toBeNull();
  });

  it("reports no error for a blank session error", () => {
    expect(sessionOnly("", "interrupted").lastError).toBeNull();
    expect(sessionOnly("  \n", "interrupted").lastError).toBeNull();
  });

  it("keeps a session error that has real text", () => {
    expect(
      sessionOnly("The provider event stream closed unexpectedly", "interrupted").lastError,
    ).toBe("The provider event stream closed unexpectedly");
  });

  it("leaves other runs alone, so a failed run still reports its placeholder", () => {
    expect(sessionOnly("Provider turn failed.", "failed").lastError).toBe("Provider turn failed.");
    expect(sessionOnly("Provider turn failed.", null).lastError).toBe("Provider turn failed.");
  });
});
