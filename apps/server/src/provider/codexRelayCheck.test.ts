import { CodexSettings, type CodexRelay } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as Logger from "effect/Logger";
import {
  checkClaudeRelay,
  checkCodexRelay,
  classifyRelaySendFailure,
  fetchCodexRelayModels,
  MAX_CODEX_RELAY_MODELS,
  type CodexRelayCheck,
} from "./codexRelayCheck.ts";

const decodeSettings = Schema.decodeUnknownSync(CodexSettings);
const relayOf = (input: Record<string, unknown> = {}): CodexRelay => {
  const relay = decodeSettings({
    relay: { baseUrl: "https://relay.example.com/v1/", ...input },
  }).relay;
  if (relay === undefined) throw new Error("relay did not decode");
  return relay;
};

const respondWith = (make: (request: HttpClientRequest.HttpClientRequest) => Response) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, make(request))));

const check = (
  client: HttpClient.HttpClient,
  relay: CodexRelay = relayOf(),
): Effect.Effect<CodexRelayCheck> =>
  checkCodexRelay(relay).pipe(Effect.provideService(HttpClient.HttpClient, client));

it.effect.each([
  [200, "available", "ok"],
  [400, "available", "request_rejected"],
  [422, "available", "request_rejected"],
  [429, "available", "rate_limited"],
  [401, "unauthorized", "key_rejected"],
  [403, "unauthorized", "forbidden"],
  [404, "unreachable", "not_found"],
  [405, "unreachable", "not_found"],
  [500, "unreachable", "server_error"],
  [502, "unreachable", "server_error"],
  [402, "unreachable", "unexpected_status"],
] as const)("classifies HTTP %i as %s (%s)", ([status, expected, reason]) =>
  Effect.gen(function* () {
    const result = yield* check(respondWith(() => new Response("{}", { status })));
    expect(result).toEqual({ status: expected, reason });
    // A send that fails with the same status reads as the check reads it.
    if (reason !== "ok") {
      expect(classifyRelaySendFailure({ status, code: null, message: null })).toBe(reason);
    }
  }),
);

it.each([
  [
    "idle timeout",
    "responseStreamDisconnected",
    "stream disconnected: idle timeout waiting for SSE",
    "timeout",
  ],
  [
    "connect timeout",
    "httpConnectionFailed",
    "error sending request: operation timed out",
    "timeout",
  ],
  [
    "refused",
    "responseStreamDisconnected",
    "Connection failed: error sending request",
    "connection",
  ],
  ["server error", "internalServerError", "high demand", "server_error"],
  ["not the relay's doing", "modelNotFound", "model is not supported", null],
  ["no signal at all", null, null, null],
] as const)("reads a send failure with no status: %s", (_name, code, message, expected) => {
  expect(classifyRelaySendFailure({ status: null, code, message })).toBe(expected);
});

it.effect("posts an empty JSON request to the responses endpoint with the key and headers", () =>
  Effect.gen(function* () {
    let seen: HttpClientRequest.HttpClientRequest | undefined;
    const client = respondWith((request) => {
      seen = request;
      return new Response("{}", { status: 400 });
    });
    yield* check(
      client,
      relayOf({
        apiKey: "relay-key-value",
        headers: [
          { name: "x-api-key", value: "header-secret-value", sensitive: true },
          { name: "x-team", value: "blue" },
          { name: "x-empty", value: "" },
        ],
      }),
    );
    assert.strictEqual(seen?.method, "POST");
    assert.strictEqual(seen?.url, "https://relay.example.com/v1/responses");
    assert.strictEqual(seen?.headers.authorization, "Bearer relay-key-value");
    assert.strictEqual(seen?.headers["x-api-key"], "header-secret-value");
    assert.strictEqual(seen?.headers["x-team"], "blue");
    assert.isUndefined(seen?.headers["x-empty"]);
    assert.strictEqual(seen?.headers["content-type"], "application/json");
  }),
);

it.effect(
  "posts an empty request to /v1/messages as Claude Code would: bearer token, API version, no x-api-key",
  () =>
    Effect.gen(function* () {
      let seen: HttpClientRequest.HttpClientRequest | undefined;
      const client = respondWith((request) => {
        seen = request;
        return new Response("{}", { status: 400 });
      });
      const result = yield* checkClaudeRelay({
        baseUrl: "https://relay.example.com",
        apiKey: "relay-key-value",
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      assert.deepStrictEqual(result, { status: "available", reason: "request_rejected" });
      assert.strictEqual(seen?.method, "POST");
      assert.strictEqual(seen?.url, "https://relay.example.com/v1/messages");
      assert.strictEqual(seen?.headers.authorization, "Bearer relay-key-value");
      assert.strictEqual(seen?.headers["anthropic-version"], "2023-06-01");
      assert.isUndefined(seen?.headers["x-api-key"]);
    }),
);

it.effect("sends no trace headers to the relay", () =>
  Effect.gen(function* () {
    let seen: HttpClientRequest.HttpClientRequest | undefined;
    yield* check(
      respondWith((request) => {
        seen = request;
        return new Response("{}", { status: 200 });
      }),
    ).pipe(Effect.withSpan("outer"));
    assert.isUndefined(seen?.headers.traceparent);
    assert.isUndefined(seen?.headers.b3);
  }),
);

it.effect("sends no credentials the relay was not given", () =>
  Effect.gen(function* () {
    let seen: HttpClientRequest.HttpClientRequest | undefined;
    yield* check(
      respondWith((request) => {
        seen = request;
        return new Response("{}", { status: 200 });
      }),
    );
    assert.isUndefined(seen?.headers.authorization);
  }),
);

it.effect("does not read the response body, so a reply that never ends cannot hold it", () =>
  Effect.gen(function* () {
    const result = yield* check(
      respondWith(
        () =>
          new Response(new ReadableStream({ pull: () => new Promise<void>(() => undefined) }), {
            status: 200,
          }),
      ),
    );
    assert.deepStrictEqual(result, { status: "available", reason: "ok" });
  }),
);

it.effect("never echoes the other side's body or the key in its result", () =>
  Effect.gen(function* () {
    const result = yield* check(
      respondWith(() => new Response("upstream says relay-key-value is wrong", { status: 401 })),
      relayOf({ apiKey: "relay-key-value" }),
    );
    assert.notInclude(JSON.stringify(result), "relay-key-value");
    assert.notInclude(JSON.stringify(result), "upstream");
  }),
);

it.effect("reports a transport failure as unreachable", () =>
  Effect.gen(function* () {
    const client = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      ),
    );
    assert.deepStrictEqual(yield* check(client), { status: "unreachable", reason: "connection" });
  }),
);

it.effect("gives up on a relay that never answers", () =>
  Effect.gen(function* () {
    const fiber = yield* check(HttpClient.make(() => Effect.never)).pipe(Effect.forkChild);
    yield* TestClock.adjust("14 seconds");
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(fiber), { status: "unreachable", reason: "timeout" });
  }),
);

it.live("does not follow a redirect, which could carry the key to another origin", () =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const created = NodeHttp.createServer((request, response) => {
              paths.push(request.url ?? "");
              response.writeHead(302, { location: "/elsewhere" });
              response.end();
            });
            created.listen(0, "127.0.0.1", () => resolve(created));
          }),
      ),
      (created) => Effect.sync(() => created.close()),
    );
    const { port } = server.address() as { port: number };
    const result = yield* checkCodexRelay(
      relayOf({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "relay-key-value" }),
    ).pipe(Effect.provide(FetchHttpClient.layer));

    assert.deepStrictEqual(paths, ["/v1/responses"]);
    assert.strictEqual(result.status, "unreachable");
  }).pipe(Effect.scoped),
);

const listModels = (client: HttpClient.HttpClient, relay: CodexRelay = relayOf()) =>
  fetchCodexRelayModels(relay).pipe(Effect.provideService(HttpClient.HttpClient, client));

const modelsBody = (...ids: ReadonlyArray<unknown>) =>
  JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });

const transportFailure = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request }),
    }),
  ),
);

it.effect("lists the ids of an OpenAI-format models reply, once each, in order", () =>
  Effect.gen(function* () {
    const models = yield* listModels(
      respondWith(() => new Response(modelsBody("gpt-b", "gpt-a", "gpt-b", " gpt-c "))),
    );
    assert.deepStrictEqual(models, ["gpt-b", "gpt-a", "gpt-c"]);
  }),
);

it.effect("asks for GET {base}/models with the key and headers the responses request carries", () =>
  Effect.gen(function* () {
    let seen: HttpClientRequest.HttpClientRequest | undefined;
    yield* listModels(
      respondWith((request) => {
        seen = request;
        return new Response(modelsBody("gpt-a"));
      }),
      relayOf({
        apiKey: "relay-key-value",
        headers: [
          { name: "x-api-key", value: "header-secret-value", sensitive: true },
          { name: "x-team", value: "blue" },
          { name: "x-empty", value: "" },
        ],
      }),
    );
    assert.strictEqual(seen?.method, "GET");
    assert.strictEqual(seen?.url, "https://relay.example.com/v1/models");
    assert.strictEqual(seen?.headers.authorization, "Bearer relay-key-value");
    assert.strictEqual(seen?.headers["x-api-key"], "header-secret-value");
    assert.strictEqual(seen?.headers["x-team"], "blue");
    assert.isUndefined(seen?.headers["x-empty"]);
  }),
);

it.effect("falls back to /v1/models when the base URL omitted /v1", () =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const models = yield* listModels(
      respondWith((request) => {
        paths.push(new URL(request.url).pathname);
        return paths.length === 1
          ? new Response("not found", { status: 404 })
          : new Response(modelsBody("gpt-live"));
      }),
      relayOf({ baseUrl: "https://relay.example.com" }),
    );
    assert.deepStrictEqual(paths, ["/models", "/v1/models"]);
    assert.deepStrictEqual(models, ["gpt-live"]);
  }),
);

it.effect("does not append /v1 twice", () =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const models = yield* listModels(
      respondWith((request) => {
        paths.push(new URL(request.url).pathname);
        return new Response("nope", { status: 404 });
      }),
      relayOf({ baseUrl: "https://relay.example.com/v1" }),
    );
    assert.deepStrictEqual(paths, ["/v1/models"]);
    assert.deepStrictEqual(models, []);
  }),
);

it.effect("falls back after a transport failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const models = yield* listModels(
      HttpClient.make((request) => {
        calls += 1;
        if (calls === 1)
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            }),
          );
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(modelsBody("gpt-live"))),
        );
      }),
      relayOf({ baseUrl: "https://relay.example.com" }),
    );
    assert.deepStrictEqual(models, ["gpt-live"]);
  }),
);

it.effect("applies catalog limits to the fallback response", () =>
  Effect.gen(function* () {
    let calls = 0;
    const ids = Array.from({ length: MAX_CODEX_RELAY_MODELS + 1 }, (_, index) => `m-${index}`);
    const models = yield* listModels(
      respondWith(() => {
        calls += 1;
        return calls === 1
          ? new Response("nope", { status: 404 })
          : new Response(modelsBody(...ids));
      }),
      relayOf({ baseUrl: "https://relay.example.com" }),
    );
    assert.strictEqual(models.length, MAX_CODEX_RELAY_MODELS);
  }),
);

it.effect("gives no models for a fallback reply past the size limit", () =>
  Effect.gen(function* () {
    const encoder = new TextEncoder();
    const sizes = [
      () =>
        new Response(modelsBody("gpt-a"), {
          headers: { "content-length": String(50 * 1024 * 1024) },
        }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(encoder.encode(modelsBody("gpt-a")));
              for (let index = 0; index < 32; index += 1) {
                controller.enqueue(encoder.encode(" ".repeat(64 * 1024)));
              }
              controller.close();
            },
          }),
        ),
    ];
    for (const oversized of sizes) {
      let calls = 0;
      const models = yield* listModels(
        respondWith(() => {
          calls += 1;
          return calls === 1 ? new Response("nope", { status: 404 }) : oversized();
        }),
        relayOf({ baseUrl: "https://relay.example.com" }),
      );
      assert.deepStrictEqual(models, []);
    }
  }),
);

it.effect("shares one deadline between the first request and the fallback", () =>
  Effect.gen(function* () {
    let calls = 0;
    const slow = HttpClient.make((request) => {
      calls += 1;
      const answer =
        calls === 1 ? new Response("nope", { status: 404 }) : new Response(modelsBody("gpt-live"));
      return Effect.sleep("10 seconds").pipe(
        Effect.as(HttpClientResponse.fromWeb(request, answer)),
      );
    });
    const fiber = yield* listModels(slow, relayOf({ baseUrl: "https://relay.example.com" })).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("14 seconds");
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(fiber), []);
  }),
);

it.effect("filters non-conversational model ids", () =>
  Effect.gen(function* () {
    const models = yield* listModels(
      respondWith(
        () =>
          new Response(
            modelsBody(
              "gpt-chat",
              "deepseek-chat",
              "llama-3.2-11b-vision",
              "gemini-2.5-flash",
              "llava-image-chat",
              "text-embedding-3-small",
              "whisper-1",
              "gpt-image-1",
              "dall-e-3",
            ),
          ),
      ),
    );
    assert.deepStrictEqual(models, [
      "gpt-chat",
      "deepseek-chat",
      "llama-3.2-11b-vision",
      "gemini-2.5-flash",
      "llava-image-chat",
    ]);
  }),
);

it.effect("sends no credentials the relay was not given, and no trace headers", () =>
  Effect.gen(function* () {
    let seen: HttpClientRequest.HttpClientRequest | undefined;
    yield* listModels(
      respondWith((request) => {
        seen = request;
        return new Response(modelsBody("gpt-a"));
      }),
    ).pipe(Effect.withSpan("outer"));
    assert.isUndefined(seen?.headers.authorization);
    assert.isUndefined(seen?.headers.traceparent);
  }),
);

it.effect("keeps the key and header values out of the log, whatever the reply", () =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make((options) => {
      lines.push(JSON.stringify([options.message, String(options.cause)]));
    });
    const relay = relayOf({
      apiKey: "relay-key-value",
      headers: [{ name: "x-api-key", value: "header-secret-value", sensitive: true }],
    });
    // The capture itself works: a line logged here is seen.
    yield* Effect.logWarning("canary").pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    for (const status of [200, 401, 500]) {
      yield* listModels(
        respondWith(() => new Response("relay-key-value", { status })),
        relay,
      ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    }
    yield* listModels(transportFailure, relay).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    assert.notInclude(lines.join("\n"), "relay-key-value");
    assert.notInclude(lines.join("\n"), "header-secret-value");
  }),
);

it.effect.each([
  ["not JSON", "<html>nope</html>"],
  ["an empty body", ""],
  ["a bare array", JSON.stringify([{ id: "gpt-a" }])],
  ["no data field", JSON.stringify({ models: [{ id: "gpt-a" }] })],
  ["data that is not a list", JSON.stringify({ data: { id: "gpt-a" } })],
  ["null", "null"],
] as const)("gives no models for a reply that is %s", ([_name, body]) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* listModels(respondWith(() => new Response(body))), []);
  }),
);

it.effect("keeps only string ids from a list that mixes in other entries", () =>
  Effect.gen(function* () {
    const body = JSON.stringify({
      data: [
        { id: "gpt-a" },
        { id: 7 },
        { id: "" },
        { id: "  " },
        {},
        null,
        "gpt-x",
        { id: "gpt-b" },
      ],
    });
    assert.deepStrictEqual(yield* listModels(respondWith(() => new Response(body))), [
      "gpt-a",
      "gpt-b",
    ]);
  }),
);

it.effect("drops an id too long to be a model name", () =>
  Effect.gen(function* () {
    const models = yield* listModels(
      respondWith(() => new Response(modelsBody("x".repeat(500), "gpt-a"))),
    );
    assert.deepStrictEqual(models, ["gpt-a"]);
  }),
);

it.effect("stops at the model limit", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: MAX_CODEX_RELAY_MODELS + 50 }, (_, index) => `m-${index}`);
    const models = yield* listModels(respondWith(() => new Response(modelsBody(...ids))));
    assert.strictEqual(models.length, MAX_CODEX_RELAY_MODELS);
    assert.strictEqual(models[0], "m-0");
  }),
);

it.effect.each([401, 403, 404, 429, 500] as const)("gives no models for HTTP %i", (status) =>
  Effect.gen(function* () {
    const models = yield* listModels(
      respondWith(() => new Response(modelsBody("gpt-a"), { status })),
    );
    assert.deepStrictEqual(models, []);
  }),
);

it.effect("gives no models for a reply that declares itself too large", () =>
  Effect.gen(function* () {
    const models = yield* listModels(
      respondWith(
        () =>
          new Response(modelsBody("gpt-a"), {
            headers: { "content-length": String(50 * 1024 * 1024) },
          }),
      ),
    );
    assert.deepStrictEqual(models, []);
  }),
);

it.effect("gives no models for a reply past the size limit, even when its start is a list", () =>
  Effect.gen(function* () {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(modelsBody("gpt-a")));
        // 2 MiB of padding after a complete list, in chunks.
        for (let index = 0; index < 32; index += 1) {
          controller.enqueue(encoder.encode(" ".repeat(64 * 1024)));
        }
        controller.close();
      },
    });
    assert.deepStrictEqual(yield* listModels(respondWith(() => new Response(body))), []);
  }),
);

it.effect("stops reading a reply that never ends, and gives no models", () =>
  Effect.gen(function* () {
    let sent = 0;
    const chunk = new TextEncoder().encode(" ".repeat(64 * 1024));
    const models = yield* listModels(
      respondWith(
        () =>
          new Response(
            new ReadableStream({
              pull: (controller) => {
                sent += 1;
                controller.enqueue(chunk);
              },
            }),
          ),
      ),
    );
    assert.deepStrictEqual(models, []);
    // 1 MiB in 64 KiB chunks; a few more may already be queued.
    assert.isBelow(sent, 40);
  }),
);

it.effect("gives no models once the relay has been silent for the deadline", () =>
  Effect.gen(function* () {
    const fiber = yield* listModels(HttpClient.make(() => Effect.never)).pipe(Effect.forkChild);
    yield* TestClock.adjust("14 seconds");
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(fiber), []);
  }),
);

it.effect("gives no models for a body that stalls partway", () =>
  Effect.gen(function* () {
    const fiber = yield* listModels(
      respondWith(
        () =>
          new Response(
            new ReadableStream({
              start: (controller) => controller.enqueue(new TextEncoder().encode('{"data":[')),
              pull: () => new Promise<void>(() => undefined),
            }),
          ),
      ),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    assert.deepStrictEqual(yield* Fiber.join(fiber), []);
  }),
);

it.effect("gives no models when the relay cannot be reached", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* listModels(transportFailure), []);
  }),
);

it.live("does not follow a redirect when listing models, which could carry the key elsewhere", () =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const created = NodeHttp.createServer((request, response) => {
              paths.push(request.url ?? "");
              response.writeHead(302, { location: "/elsewhere" });
              response.end();
            });
            created.listen(0, "127.0.0.1", () => resolve(created));
          }),
      ),
      (created) => Effect.sync(() => created.close()),
    );
    const { port } = server.address() as { port: number };
    const models = yield* fetchCodexRelayModels(
      relayOf({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "relay-key-value" }),
    ).pipe(Effect.provide(FetchHttpClient.layer));

    assert.deepStrictEqual(paths, ["/v1/models"]);
    assert.deepStrictEqual(models, []);
  }).pipe(Effect.scoped),
);
