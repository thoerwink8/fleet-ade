import {
  CodexRelayTestError,
  CodexSettings,
  type CodexRelay,
  type CodexRelayCheckResult,
  type TestCodexRelayInput,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { checkCodexRelay } from "./codexRelayCheck.ts";

/** Runs the relay check from Settings' Test button on the form's current values. */
export class CodexRelayTester extends Context.Service<
  CodexRelayTester,
  {
    readonly test: (
      input: TestCodexRelayInput,
    ) => Effect.Effect<CodexRelayCheckResult, CodexRelayTestError>;
  }
>()("t3/provider/CodexRelayTester") {}

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const headerKey = (name: string) => name.toLowerCase();

/**
 * Swaps each redacted credential in a form's relay for the one saved under the same slot: a
 * client only ever holds the placeholder for a saved key, so a test of unsaved edits would
 * otherwise send the placeholder to the relay. A placeholder with nothing saved behind it gives
 * `undefined`: the caller must fail, never send it as a literal.
 */
function restoreRelayCredentials(
  relay: CodexRelay,
  saved: CodexRelay | undefined,
): CodexRelay | undefined {
  const savedHeaders = new Map(
    (saved?.headers ?? []).map((header) => [headerKey(header.name), header] as const),
  );
  let complete = true;
  const headers = relay.headers.map((header) => {
    if (!header.sensitive || header.value !== SECRET_REDACTED) return header;
    const stored = savedHeaders.get(headerKey(header.name));
    if (stored === undefined || !stored.sensitive) {
      complete = false;
      return header;
    }
    return { ...header, value: stored.value };
  });
  let apiKey = relay.apiKey;
  if (apiKey === SECRET_REDACTED) {
    if (saved?.apiKey === undefined) complete = false;
    else apiKey = saved.apiKey;
  }
  if (!complete) return undefined;
  const { apiKey: _omit, ...rest } = relay;
  return { ...rest, headers, ...(apiKey === undefined ? {} : { apiKey }) };
}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;

  const test = Effect.fn("CodexRelayTester.test")(function* (input: TestCodexRelayInput) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () => new CodexRelayTestError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    const instance =
      input.instanceId === undefined ? undefined : settings.providerInstances?.[input.instanceId];
    const saved =
      instance?.driver === "codex"
        ? Option.getOrUndefined(decodeCodexSettings(instance.config ?? {}))?.relay
        : undefined;
    const relay = restoreRelayCredentials(input.relay, saved);
    if (relay === undefined) {
      return yield* new CodexRelayTestError({
        detail: "There is no saved key or header value to test with. Enter it again.",
      });
    }
    const apiKey =
      relay.apiKey === undefined
        ? undefined
        : yield* requireSettingsSecret(secrets, relay.apiKey).pipe(
            Effect.mapError((cause) => new CodexRelayTestError({ detail: cause.message })),
          );
    return yield* checkCodexRelay({
      ...relay,
      ...(apiKey === undefined ? {} : { apiKey }),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  return CodexRelayTester.of({ test });
});

export const layer = Layer.effect(CodexRelayTester, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
