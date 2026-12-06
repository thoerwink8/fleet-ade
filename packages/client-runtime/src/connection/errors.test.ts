import { describe, expect, it } from "@effect/vitest";

import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  EnvironmentAuthCredentialFailureReason,
  EnvironmentAuthInvalidError,
  EnvironmentAuthInvalidReason,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import { pairingRejectionMessage } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { RemoteEnvironmentAuthFetchError, RemoteEnvironmentAuthTimeoutError } from "../rpc/http.ts";

// The previous contract shape: struct decoding drops the key it does not know.
class LegacyAuthInvalidError extends Schema.TaggedError<LegacyAuthInvalidError>()(
  "EnvironmentAuthInvalidError",
  {
    code: Schema.Literal("auth_invalid"),
    reason: EnvironmentAuthInvalidReason,
    credentialFailureReason: Schema.optionalKey(EnvironmentAuthCredentialFailureReason),
    traceId: Schema.String,
  },
) {}
const decodeLegacyWireAuthInvalid = Schema.decodeUnknownSync(
  Schema.fromJsonString(LegacyAuthInvalidError),
);

describe("mapRemoteEnvironmentError", () => {
  it("blocks an invalid credential with the server's trace id", () => {
    const mapped = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      traceId: "trace-1",
      hop: "server",
    });
    expect(mapped.detail).toContain("配对码无效");
  });

  it.each([
    { credentialFailureReason: "consumed", detail: "这个配对码已经用过了。" },
    { credentialFailureReason: "expired", detail: "这个配对码已过期。" },
    { credentialFailureReason: "invalid", detail: "配对码无效。" },
    { credentialFailureReason: undefined, detail: "配对码无效。" },
  ] as const)(
    "explains a $credentialFailureReason pairing rejection and where to get a new code",
    ({ credentialFailureReason, detail }) => {
      const mapped = mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
          traceId: "trace-pairing",
        }),
      );
      expect(mapped).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        hop: "server",
      });
      expect(mapped.detail).toContain(detail);
      expect(mapped.detail).toContain("设置 → 连接");
      expect(mapped.detail).toContain("t3 pair");
    },
  );

  // The bodies are what servers put on the wire, decoded the way the HTTP client decodes them.
  // A removed device's rejection carries the detail key beside the unchanged reason fields; a
  // server from before the detail key sends the second shape for it.
  const decodeWireAuthInvalid = Schema.decodeUnknownSync(
    Schema.fromJsonString(EnvironmentAuthInvalidError),
  );
  it.each([
    {
      name: "a server that reports the removal",
      body: '{"_tag":"EnvironmentAuthInvalidError","code":"auth_invalid","reason":"invalid_credential","credentialFailureDetail":"revoked","traceId":"t-1"}',
      detail: "那台电脑已移除这台设备，在那台的 设置 → 连接 重新配对。",
      credentialFailureDetail: "revoked",
    },
    {
      name: "a server that sends no reason",
      body: '{"_tag":"EnvironmentAuthInvalidError","code":"auth_invalid","reason":"invalid_credential","traceId":"t-2"}',
      detail: "配对码无效。在那台电脑的 设置 → 连接 里点「创建链接」，或在那台电脑上运行 t3 pair。",
      credentialFailureDetail: undefined,
    },
  ])(
    "words a removed device's rejection from $name",
    ({ body, detail, credentialFailureDetail }) => {
      const mapped = mapRemoteEnvironmentError(decodeWireAuthInvalid(body));
      expect(mapped).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        detail,
      });
      // The settings row reads this flag rather than matching the wording.
      expect((mapped as { credentialFailureDetail?: string }).credentialFailureDetail).toBe(
        credentialFailureDetail,
      );
    },
  );

  it("keeps the old wording for a client that predates the detail key", () => {
    const legacy = decodeLegacyWireAuthInvalid(
      '{"_tag":"EnvironmentAuthInvalidError","code":"auth_invalid","reason":"invalid_credential","credentialFailureDetail":"revoked","traceId":"t-1"}',
    );
    expect(legacy.credentialFailureReason).toBeUndefined();
    expect(pairingRejectionMessage(legacy.credentialFailureReason, "that")).toContain("配对码无效");
  });

  it("blocks a scope refusal as a permission problem", () => {
    const mapped = mapRemoteEnvironmentError(
      new EnvironmentScopeRequiredError({
        code: "insufficient_scope",
        requiredScope: "orchestration:read",
        traceId: "trace-2",
      }),
    );
    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
      traceId: "trace-2",
      hop: "server",
    });
  });

  it.each([
    new RemoteEnvironmentAuthFetchError({
      message: "Failed to fetch remote environment endpoint.",
      cause: new TypeError("Failed to fetch"),
    }),
    new RemoteEnvironmentAuthTimeoutError({
      requestUrl: "https://environment.example.test",
      timeoutMs: 10_000,
    }),
  ])("maps $error._tag to a transient error", (error) => {
    const mapped = mapRemoteEnvironmentError(error);
    expect(mapped).toMatchObject({
      _tag: "ConnectionTransientError",
      detail: error.message,
      hop: "server",
    });
  });
});
