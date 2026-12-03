import {
  ClaudeSettings,
  CodexRelayTestError,
  type CodexRelayCheckResult,
  type TestClaudeRelayInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import { relayKeySourceError } from "./codexRelay.ts";
import { checkClaudeRelay } from "./codexRelayCheck.ts";
import { relayCredentialAddressError, SECRET_REDACTED } from "../settingsSecrets.ts";

/** Runs the relay check from a Claude instance's Test button on the form's current values. */
export class ClaudeRelayTester extends Context.Service<
  ClaudeRelayTester,
  {
    readonly test: (
      input: TestClaudeRelayInput,
    ) => Effect.Effect<CodexRelayCheckResult, CodexRelayTestError>;
  }
>()("t3/provider/ClaudeRelayTester") {}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;

  const test = Effect.fn("ClaudeRelayTester.test")(function* (input: TestClaudeRelayInput) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () => new CodexRelayTestError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    const instance =
      input.instanceId === undefined ? undefined : settings.providerInstances?.[input.instanceId];
    const saved =
      instance?.driver === "claudeAgent"
        ? Option.getOrUndefined(decodeClaudeSettings(instance.config ?? {}))?.relay
        : undefined;
    const addressError = relayCredentialAddressError(input.relay, saved);
    if (addressError !== undefined) return yield* new CodexRelayTestError({ detail: addressError });
    // A client holds only the placeholder for a saved key; with nothing saved behind it, the
    // placeholder must never be sent as a literal.
    const apiKey = input.relay.apiKey === SECRET_REDACTED ? saved?.apiKey : input.relay.apiKey;
    if (apiKey === undefined && input.relay.apiKey === SECRET_REDACTED) {
      return yield* new CodexRelayTestError({
        detail: "There is no saved key to test with. Enter it again.",
      });
    }
    const relay = { baseUrl: input.relay.baseUrl, ...(apiKey === undefined ? {} : { apiKey }) };
    const detail = relayKeySourceError(relay);
    if (detail !== undefined) return yield* new CodexRelayTestError({ detail });
    return yield* checkClaudeRelay(relay).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  return ClaudeRelayTester.of({ test });
});

export const layer = Layer.effect(ClaudeRelayTester, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
