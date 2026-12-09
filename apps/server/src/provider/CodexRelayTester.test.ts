import { it } from "@effect/vitest";
import {
  CodexRelayTestError,
  ProviderInstanceId,
  SecretProviderId,
  type TestCodexRelayInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as CodexRelayTester from "./CodexRelayTester.ts";

const SAVED = ProviderInstanceId.make("codex_relay");
const ENV_SAVED = ProviderInstanceId.make("codex_env_relay");

const layer = Layer.effect(CodexRelayTester.CodexRelayTester, CodexRelayTester.make).pipe(
  Layer.provideMerge(
    ServerSettings.layerTest({
      providerInstances: {
        [ENV_SAVED]: {
          driver: "codex",
          config: {
            setupMode: "existing",
            relay: { baseUrl: "https://env.test/v1", apiKeyEnv: "T3_TEST_RELAY_KEY_VAR" },
          },
        },
        [SAVED]: {
          driver: "codex",
          config: {
            setupMode: "existing",
            relay: {
              baseUrl: "https://saved.test/v1",
              apiKey: "saved-key",
              headers: [{ name: "X-Team", value: "saved-header", sensitive: true }],
            },
          },
        },
      },
    }),
  ),
  Layer.provide(FetchHttpClient.layer),
);

const run = (input: TestCodexRelayInput, status = 200) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response("secret body", { status }));
    const tester = yield* CodexRelayTester.CodexRelayTester;
    const result = yield* tester
      .test(input)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    return { result, upstream };
  }).pipe(Effect.provide(layer));

const relay = (overrides: Partial<TestCodexRelayInput["relay"]>): TestCodexRelayInput["relay"] => ({
  baseUrl: "https://form.test/v1",
  headers: [],
  ...overrides,
});

it.effect("tests the form's values, so unsaved edits are what gets checked", () =>
  Effect.gen(function* () {
    const { result, upstream } = yield* run({
      relay: relay({
        apiKey: "typed-key",
        headers: [{ name: "X-Team", value: "v", sensitive: false }],
      }),
    });
    expect(result).toEqual({ status: "available", reason: "ok" });
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://form.test/v1/responses");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer typed-key");
    expect(JSON.stringify(result)).not.toContain("secret body");
  }),
);

it.effect("sends the saved key and header value in place of their redacted placeholders", () =>
  Effect.gen(function* () {
    const { upstream } = yield* run({
      instanceId: SAVED,
      relay: relay({
        baseUrl: "https://saved.test/v1",
        apiKey: SECRET_REDACTED,
        headers: [{ name: "x-team", value: SECRET_REDACTED, sensitive: true }],
      }),
    });
    const headers = new Headers(upstream.mock.calls[0]![1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer saved-key");
    expect(headers.get("x-team")).toBe("saved-header");
    for (const [, init] of upstream.mock.calls) {
      expect(JSON.stringify(init?.headers)).not.toContain(SECRET_REDACTED);
    }
  }),
);

it.effect.each([
  {
    name: "changed address with saved key",
    input: { instanceId: SAVED, relay: relay({ apiKey: SECRET_REDACTED }) },
  },
  {
    name: "changed address with saved header",
    input: {
      instanceId: SAVED,
      relay: relay({ headers: [{ name: "X-Team", sensitive: true, value: SECRET_REDACTED }] }),
    },
  },
  { name: "no instance named", input: { relay: relay({ apiKey: SECRET_REDACTED }) } },
  {
    name: "an instance without that key",
    input: {
      instanceId: ProviderInstanceId.make("missing"),
      relay: relay({ apiKey: SECRET_REDACTED }),
    },
  },
  {
    name: "a header with nothing saved",
    input: {
      instanceId: SAVED,
      relay: relay({
        baseUrl: "https://saved.test/v1",
        headers: [{ name: "X-Other", value: SECRET_REDACTED, sensitive: true }],
      }),
    },
  },
])("refuses to send a placeholder when $name has nothing saved behind it", ({ input }) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const tester = yield* CodexRelayTester.CodexRelayTester;
    const failure = yield* Effect.flip(
      tester.test(input).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure).toBeInstanceOf(CodexRelayTestError);
    expect(upstream).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a relay key reference before contacting the endpoint", () =>
  Effect.gen(function* () {
    const tester = yield* CodexRelayTester.CodexRelayTester;
    const failure = yield* Effect.flip(
      tester.test({
        relay: relay({
          apiKey: { provider: SecretProviderId.make("vault"), reference: "relay-key" },
        }),
      }),
    );
    expect(failure.detail).toContain("enter the key itself");
  }).pipe(Effect.provide(layer)),
);

it.effect("reports a rejected key as unauthorized without the relay's reply", () =>
  Effect.gen(function* () {
    const { result } = yield* run({ relay: relay({ apiKey: "wrong" }) }, 401);
    expect(result).toEqual({ status: "unauthorized", reason: "key_rejected" });
  }),
);

it.effect("tests with the key held in the environment variable the saved relay names", () =>
  Effect.gen(function* () {
    vi.stubEnv("T3_TEST_RELAY_KEY_VAR", "env-held-key");
    const { upstream } = yield* run({
      instanceId: ENV_SAVED,
      relay: relay({ baseUrl: "https://env.test/v1", apiKeyEnv: "T3_TEST_RELAY_KEY_VAR" }),
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    const [, init] = upstream.mock.calls[0]!;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer env-held-key");
  }),
);

it.effect.each([
  {
    name: "a variable the client names on an unsaved relay",
    input: { relay: relay({ apiKeyEnv: "GITHUB_TOKEN" }) },
  },
  {
    name: "a different variable than the saved one",
    input: {
      instanceId: ENV_SAVED,
      relay: relay({ baseUrl: "https://env.test/v1", apiKeyEnv: "GITHUB_TOKEN" }),
    },
  },
  {
    name: "the saved variable sent to another address",
    input: {
      instanceId: ENV_SAVED,
      relay: relay({ baseUrl: "https://attacker.test/v1", apiKeyEnv: "T3_TEST_RELAY_KEY_VAR" }),
    },
  },
])("refuses $name without sending anything", ({ input }) =>
  Effect.gen(function* () {
    vi.stubEnv("GITHUB_TOKEN", "must-not-leave");
    vi.stubEnv("T3_TEST_RELAY_KEY_VAR", "must-not-leave");
    const upstream = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    const tester = yield* CodexRelayTester.CodexRelayTester;
    const failure = yield* tester
      .test(input)
      .pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.flip,
        Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
      );
    expect(failure.detail).toMatch(/environment variable/i);
    expect(upstream).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);
