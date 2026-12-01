import { settingsSecretLiteral, type CodexRelay } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

/** Why a relay check came out as it did; a category only, never anything the other side sent. */
export type CodexRelayCheck =
  | { readonly status: "available"; readonly reason: "ok" | "request_rejected" | "rate_limited" }
  | {
      readonly status: "unreachable";
      readonly reason:
        | "timeout"
        | "connection"
        | "not_found"
        | "server_error"
        | "unexpected_status";
    }
  | { readonly status: "unauthorized"; readonly reason: "key_rejected" | "forbidden" };

const CODEX_RELAY_CHECK_TIMEOUT = "15 seconds";

const classifyStatus = (status: number): CodexRelayCheck => {
  if (status >= 200 && status < 300) return { status: "available", reason: "ok" };
  if (status === 401) return { status: "unauthorized", reason: "key_rejected" };
  if (status === 403) return { status: "unauthorized", reason: "forbidden" };
  if (status === 429) return { status: "available", reason: "rate_limited" };
  // The relay read the empty request and refused its content, which means it is up and let us in.
  if (status === 400 || status === 422) {
    return { status: "available", reason: "request_rejected" };
  }
  if (status === 404 || status === 405) {
    return { status: "unreachable", reason: "not_found" };
  }
  if (status >= 500) return { status: "unreachable", reason: "server_error" };
  return { status: "unreachable", reason: "unexpected_status" };
};

/**
 * One empty `POST {base}/responses`: a relay that authenticates it and then finds it empty is
 * usable; 401 or 403 is not. Costs no tokens. Only the status is read, never the body, so a huge
 * or endless reply cannot hold the check and nothing the relay says reaches a client.
 */
export const checkCodexRelay = Effect.fn("CodexRelay.check")(
  function* (relay: CodexRelay) {
    const http = yield* HttpClient.HttpClient;
    const apiKey = settingsSecretLiteral(relay.apiKey);
    const request = HttpClientRequest.post(`${relay.baseUrl}/responses`).pipe(
      HttpClientRequest.setHeaders({
        ...Object.fromEntries(
          relay.headers
            .filter((header) => header.value !== "")
            .map((header) => [header.name, header.value]),
        ),
        ...(apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` }),
      }),
      HttpClientRequest.bodyText("{}", "application/json"),
    );
    const response = yield* http.execute(request).pipe(
      // A redirect could carry the key to another origin.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
    return classifyStatus(response.status);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: CODEX_RELAY_CHECK_TIMEOUT,
        orElse: () => Effect.succeed<CodexRelayCheck>({ status: "unreachable", reason: "timeout" }),
      }),
      Effect.orElseSucceed((): CodexRelayCheck => ({
        status: "unreachable",
        reason: "connection",
      })),
    ),
);
