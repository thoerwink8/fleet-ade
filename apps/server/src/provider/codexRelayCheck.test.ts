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

import { checkCodexRelay, type CodexRelayCheck } from "./codexRelayCheck.ts";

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
  }),
);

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
