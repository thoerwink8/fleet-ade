import {
  settingsSecretLiteral,
  type ClaudeRelay,
  type CodexRelay,
  type CodexRelayFailureReason,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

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
/** More than this many models in a list is a catalog nobody can pick from; the rest are dropped. */
export const MAX_CODEX_RELAY_MODELS = 500;
/** A model list is a few kilobytes; a reply past this is not one, and is discarded unread. */
const MAX_RELAY_MODELS_BYTES = 1024 * 1024;
const MAX_RELAY_MODEL_ID_LENGTH = 200;
const NON_CONVERSATIONAL_MODEL =
  /(?:^|[-_./:])(embedding|embeddings|tts|whisper|moderation)(?:$|[-_./:])/i;
const IMAGE_MODEL_PREFIX = /^(?:gpt-image|dall-e|imagen|stable-diffusion|flux)(?:$|[-_./:])/i;

/** The key and extra headers every request to the relay carries, whichever endpoint it is for. */
const relayRequestHeaders = (
  relay: Pick<CodexRelay, "apiKey"> & Partial<Pick<CodexRelay, "headers">>,
): Record<string, string> => {
  const apiKey = settingsSecretLiteral(relay.apiKey);
  return {
    ...Object.fromEntries(
      (relay.headers ?? [])
        .filter((header) => header.value !== "")
        .map((header) => [header.name, header.value]),
    ),
    ...(apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` }),
  };
};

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

/** A send that got no HTTP answer: it ran out of time, or never reached the relay. */
export const classifyRelayTransportFailure = (message: string | null): "timeout" | "connection" =>
  /timed?[\s_-]?out/i.test(message ?? "") ? "timeout" : "connection";

/**
 * Codex reports a failed request to the relay as an error carrying the status the relay answered
 * with, or only a code when it never got one. Reading both the way the check does keeps the two
 * telling the user the same thing; anything else (a bad request body, a sandbox error) is not the
 * relay's doing and gives none.
 */
export function classifyRelaySendFailure(input: {
  readonly status: number | null;
  readonly code: string | null;
  readonly message: string | null;
}): CodexRelayFailureReason | null {
  if (input.status !== null) {
    const { reason } = classifyStatus(input.status);
    return reason === "ok" ? "unexpected_status" : reason;
  }
  if (input.code === "internalServerError" || input.code === "serverOverloaded") {
    return "server_error";
  }
  if (
    input.code === "httpConnectionFailed" ||
    input.code === "responseStreamConnectionFailed" ||
    input.code === "responseStreamDisconnected"
  ) {
    return classifyRelayTransportFailure(input.message);
  }
  return null;
}

/** What a user may be told about a failed send; fixed text, since the real message holds the relay's reply and its address. */
export const RELAY_SEND_FAILURE_MESSAGE: Record<CodexRelayFailureReason, string> = {
  key_rejected: "The compatible endpoint rejected the API key (HTTP 401).",
  forbidden: "The compatible endpoint refused access (HTTP 403).",
  not_found: "The compatible endpoint has no such address (HTTP 404).",
  rate_limited: "The compatible endpoint is rate limiting requests (HTTP 429).",
  request_rejected: "The compatible endpoint did not accept the request.",
  server_error: "The compatible endpoint returned a server error.",
  unexpected_status: "The compatible endpoint returned an unexpected status.",
  timeout: "The compatible endpoint did not respond in time.",
  connection: "Could not connect to the compatible endpoint.",
};

/**
 * One empty POST to `url`: a relay that authenticates it and then finds it empty is usable; 401
 * or 403 is not. Costs no tokens. Only the status is read, never the body, so a huge or endless
 * reply cannot hold the check and nothing the relay says reaches a client.
 */
const checkRelayEndpoint = Effect.fn("Relay.check")(
  function* (url: string, headers: Record<string, string>) {
    const http = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders(headers),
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

export const checkCodexRelay = (relay: CodexRelay) =>
  checkRelayEndpoint(`${relay.baseUrl}/responses`, relayRequestHeaders(relay));

/**
 * Claude Code appends `/v1/messages` to its base URL and sends the key as a bearer token, so the
 * check does the same, with the version header the Messages API requires.
 */
export const checkClaudeRelay = (relay: ClaudeRelay) =>
  checkRelayEndpoint(`${relay.baseUrl}/v1/messages`, {
    "anthropic-version": "2023-06-01",
    ...relayRequestHeaders(relay),
  });

/** The model ids of an OpenAI-format `/models` reply, or none when it is not one. */
function parseCodexRelayModels(text: string): ReadonlyArray<string> | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  const data = typeof body === "object" && body !== null ? (body as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return undefined;
  const ids = new Set<string>();
  for (const entry of data) {
    if (ids.size >= MAX_CODEX_RELAY_MODELS) break;
    const id = typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : null;
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (
      trimmed === "" ||
      trimmed.length > MAX_RELAY_MODEL_ID_LENGTH ||
      NON_CONVERSATIONAL_MODEL.test(trimmed) ||
      IMAGE_MODEL_PREFIX.test(trimmed)
    )
      continue;
    ids.add(trimmed);
  }
  return [...ids];
}

/**
 * `GET {base}/models` with the same key, headers, deadline, and refusal to follow a redirect as the
 * check. Whatever goes wrong (no such endpoint, another format, too large, too slow) gives no
 * models rather than an error: the instance then offers only the models typed in by hand.
 */
export const fetchCodexRelayModels = Effect.fn("CodexRelay.fetchModels")(
  function* (relay: CodexRelay) {
    const http = yield* HttpClient.HttpClient;
    // The parser runs inside the single fetch span for each response.
    const readModels = Effect.fnUntraced(function* (
      response: HttpClientResponse.HttpClientResponse,
    ) {
      if (response.status < 200 || response.status >= 300) return undefined;
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_RELAY_MODELS_BYTES) return [];
      let received = 0;
      let tooLarge = false;
      const chunks = yield* response.stream.pipe(
        Stream.takeWhile((chunk) => {
          received += chunk.byteLength;
          tooLarge = received > MAX_RELAY_MODELS_BYTES;
          return !tooLarge;
        }),
        Stream.runCollect,
      );
      if (tooLarge) return [];
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
      text += decoder.decode();
      return parseCodexRelayModels(text);
    });
    const fetch = (path: string) =>
      http
        .execute(
          HttpClientRequest.get(path).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json",
              ...relayRequestHeaders(relay),
            }),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const primary = yield* fetch(`${relay.baseUrl}/models`).pipe(
      Effect.flatMap(readModels),
      Effect.orElseSucceed(() => undefined),
    );
    if (primary !== undefined) return primary;
    if (relay.baseUrl.endsWith("/v1")) return [];
    const fallback = yield* fetch(`${relay.baseUrl}/v1/models`).pipe(
      Effect.flatMap(readModels),
      Effect.orElseSucceed(() => undefined),
    );
    return fallback ?? [];
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: CODEX_RELAY_CHECK_TIMEOUT,
        orElse: () => Effect.succeed<ReadonlyArray<string>>([]),
      }),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ),
);
