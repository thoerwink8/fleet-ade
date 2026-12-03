import { it } from "@effect/vitest";
import {
  CodexRelayTestError,
  ProviderInstanceId,
  SecretProviderId,
  type TestClaudeRelayInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as ClaudeRelayTester from "./ClaudeRelayTester.ts";

const SAVED = ProviderInstanceId.make("claude_relay");
const KEYLESS = ProviderInstanceId.make("claude_keyless");

const layer = Layer.effect(ClaudeRelayTester.ClaudeRelayTester, ClaudeRelayTester.make).pipe(
  Layer.provideMerge(
    ServerSettings.layerTest({
      providerInstances: {
        [SAVED]: {
          driver: "claudeAgent",
          config: { relay: { baseUrl: "https://saved.test", apiKey: "saved-key" } },
        },
        [KEYLESS]: {
          driver: "claudeAgent",
          config: { relay: { baseUrl: "https://keyless.test" } },
        },
      },
    }),
  ),
  Layer.provide(FetchHttpClient.layer),
);

const run = (input: TestClaudeRelayInput, status = 200) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response("secret body", { status }));
    const tester = yield* ClaudeRelayTester.ClaudeRelayTester;
    const result = yield* tester
      .test(input)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    return { result, upstream };
  }).pipe(Effect.provide(layer));

it.effect("tests the form's values against /v1/messages with the key as a bearer token", () =>
  Effect.gen(function* () {
    const { result, upstream } = yield* run({
      relay: { baseUrl: "https://form.test", apiKey: "typed-key" },
    });
    expect(result).toEqual({ status: "available", reason: "ok" });
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://form.test/v1/messages");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer typed-key");
    expect(JSON.stringify(result)).not.toContain("secret body");
  }),
);

it.effect("sends the saved key in place of its redacted placeholder", () =>
  Effect.gen(function* () {
    const { upstream } = yield* run({
      instanceId: SAVED,
      relay: { baseUrl: "https://saved.test", apiKey: SECRET_REDACTED },
    });
    for (const [, init] of upstream.mock.calls) {
      expect(JSON.stringify(init?.headers)).not.toContain(SECRET_REDACTED);
    }
    expect(new Headers(upstream.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer saved-key",
    );
  }),
);

it.effect.each([
  {
    name: "a changed address",
    input: { instanceId: SAVED, relay: { baseUrl: "https://form.test", apiKey: SECRET_REDACTED } },
  },
  {
    name: "no instance named",
    input: { relay: { baseUrl: "https://saved.test", apiKey: SECRET_REDACTED } },
  },
  {
    name: "an instance that does not exist",
    input: {
      instanceId: ProviderInstanceId.make("missing"),
      relay: { baseUrl: "https://saved.test", apiKey: SECRET_REDACTED },
    },
  },
])("refuses to send a placeholder for $name with no saved key behind it", ({ input }) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const tester = yield* ClaudeRelayTester.ClaudeRelayTester;
    const failure = yield* Effect.flip(
      tester.test(input).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure).toBeInstanceOf(CodexRelayTestError);
    expect(upstream).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a placeholder when the saved instance has no key", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const tester = yield* ClaudeRelayTester.ClaudeRelayTester;
    const failure = yield* Effect.flip(
      tester
        .test({
          instanceId: KEYLESS,
          relay: { baseUrl: "https://keyless.test", apiKey: SECRET_REDACTED },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toContain("Enter the key");
    expect(upstream).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a relay key reference before contacting the endpoint", () =>
  Effect.gen(function* () {
    const tester = yield* ClaudeRelayTester.ClaudeRelayTester;
    const failure = yield* Effect.flip(
      tester.test({
        relay: {
          baseUrl: "https://form.test",
          apiKey: { provider: SecretProviderId.make("vault"), reference: "relay-key" },
        },
      }),
    );
    expect(failure.detail).toContain("enter the key itself");
  }).pipe(Effect.provide(layer)),
);

it.effect("reports a rejected key as unauthorized without the relay's reply", () =>
  Effect.gen(function* () {
    const { result } = yield* run(
      { relay: { baseUrl: "https://form.test", apiKey: "wrong" } },
      401,
    );
    expect(result).toEqual({ status: "unauthorized", reason: "key_rejected" });
  }),
);
