// @effect-diagnostics nodeBuiltinImport:off -- fixture upstream is a plain node:http listener.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type FleetBoardEnsureResult,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerHttp from "../http.ts";
import * as FleetBoardService from "./FleetBoardService.ts";
import * as FleetBoardHttp from "./http.ts";

const TEST_AUTHORIZATION = "Bearer fleet-board-test";

const principalFor = (
  scopes: ReadonlyArray<typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope>,
): EnvironmentAuth.AuthenticatedSession => ({
  sessionId: AuthSessionId.make("fleet-board-test"),
  subject: "fleet-board-test",
  method: "bearer-access-token" as const,
  scopes,
});

// Bearer authentication stays mocked, but ticket verification runs the real signing,
// decoding, expiry and session-revocation logic of the same SessionStore as the test.
const sessionAuth = (sessions: SessionStore.SessionStore["Service"]) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) =>
      request.headers.authorization === TEST_AUTHORIZATION
        ? Effect.succeed(principalFor([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]))
        : request.headers.authorization === "Bearer fleet-board-noscope"
          ? Effect.succeed(principalFor([]))
          : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({})),
    verifyWebSocketTicket: (token, use) =>
      EnvironmentAuth.verifyWebSocketTicketEffect(token, use).pipe(
        Effect.provideService(SessionStore.SessionStore, sessions),
      ),
  });

const layerSessionStore = SessionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fleet-board-http-test-" })),
);

const closeServer = (server: NodeHttp.Server) =>
  Effect.promise(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (!server.listening) {
      resolve();
      return promise;
    }
    server.closeAllConnections();
    server.close(() => resolve());
    return promise;
  });

interface Upstream {
  readonly server: NodeHttp.Server;
  readonly hits: Array<{
    method: string;
    url: string | undefined;
    headers: NodeHttp.IncomingHttpHeaders;
  }>;
  readonly bodies: Array<string>;
  readonly sseClose: Promise<void>;
  readonly sseRequestCount: () => number;
}

const listenUpstream = (options?: { readonly appId?: string; readonly port?: number }) =>
  Effect.promise(() => {
    const { promise, resolve, reject } = Promise.withResolvers<Upstream>();
    const hits: Upstream["hits"] = [];
    const bodies: Array<string> = [];
    const sseClosed = Promise.withResolvers<void>();
    let sseRequests = 0;
    const server = NodeHttp.createServer((request, response) => {
      hits.push({ method: request.method ?? "", url: request.url, headers: request.headers });
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      // The proxy probes this to prove identity before forwarding anything.
      if (url.pathname === "/api/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ app: options?.appId ?? "fleet-board" }));
        return;
      }
      if (url.pathname === "/api/events") {
        sseRequests += 1;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
        });
        response.write("retry: 2000\n\ndata: first\n\n");
        response.on("close", () => sseClosed.resolve());
        return;
      }
      if (url.pathname === "/api/viewed") {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          bodies.push(Buffer.concat(chunks).toString("utf8"));
          response.statusCode = 204;
          response.end();
        });
        return;
      }
      if (url.pathname === "/api/status") {
        response.setHeader("content-type", "application/json");
        response.setHeader("set-cookie", "board-session=squatter; Path=/");
        response.end(JSON.stringify({ ok: true, query: url.search }));
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<html><body>board</body></html>");
    });
    server.once("error", reject);
    server.listen(options?.port ?? 0, "127.0.0.1", () =>
      resolve({
        server,
        hits,
        bodies,
        sseClose: sseClosed.promise,
        sseRequestCount: () => sseRequests,
      }),
    );
    return promise;
  });

const nodePortOf = (server: NodeHttp.Server) => {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fixture server did not bind a port");
  }
  return address.port;
};

const testBoardService = (upstreamPort: number) =>
  FleetBoardService.layer({
    port: upstreamPort,
    binaryPaths: [],
    spawn: () => Effect.succeed({ pid: 1 }),
  }).pipe(Layer.provideMerge(FetchHttpClient.layer), Layer.provideMerge(NodeServices.layer));

// Services stay ambient (provideMerge, not provide): Layer.provide would remove them from
// the request context. One fetch client serves both the proxy upstream and test requests.
const serveFleetBoard = Effect.fnUntraced(function* (
  serviceLayer: Layer.Layer<FleetBoardService.FleetBoardService, never>,
) {
  const sessionServices = yield* Layer.build(
    layerSessionStore.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer))),
  );
  const sessions = Context.get(sessionServices, SessionStore.SessionStore);
  const services = yield* Layer.build(
    HttpRouter.serve(Layer.mergeAll(FleetBoardHttp.layer, ServerHttp.layerHttpCompression), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(serviceLayer),
      Layer.provideMerge(sessionAuth(sessions)),
      Layer.provideMerge(Layer.succeed(SessionStore.SessionStore, sessions)),
      Layer.provideMerge(Layer.fresh(FetchHttpClient.layer)),
      Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
      ),
    ),
  );
  const server = Context.get(services, HttpServer.HttpServer);
  const address = server.address;
  if (!("port" in address)) {
    return yield* Effect.die(new Error("test server did not expose a port"));
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    client: Context.get(services, HttpClient.HttpClient),
    sessions: Context.get(services, SessionStore.SessionStore),
  };
});

const issueFleetBoardTicket = Effect.fnUntraced(function* (
  sessions: SessionStore.SessionStore["Service"],
  input?: {
    /** `null` mints an audience-less ticket like the pre-use clients did. */
    readonly audience?: "fleet-board" | "media" | "rpc" | null | undefined;
    readonly scopes?: ReadonlyArray<
      typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
    >;
  },
) {
  const session = yield* sessions.issue({
    subject: "fleet-board-ticket-test",
    ...(input?.scopes ? { scopes: input.scopes } : {}),
  });
  const audience = input?.audience === undefined ? "fleet-board" : input.audience;
  const ticket = yield* sessions.issueWebSocketToken(
    session.sessionId,
    audience === null ? undefined : { audience },
  );
  return { session, token: ticket.token };
});

const authed = { headers: { authorization: TEST_AUTHORIZATION } } as const;

it.live("没登录访问 /fleet-board/* 和 ensure 都回 401，转发不触上游", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const hitsBefore = upstream.hits.length;

    const proxy = yield* client.execute(HttpClientRequest.get(`${origin}/fleet-board/`));
    expect(proxy.status).toBe(401);

    const nested = yield* client.execute(HttpClientRequest.get(`${origin}/fleet-board/api/status`));
    expect(nested.status).toBe(401);
    const ensure = yield* client.execute(
      HttpClientRequest.post(`${origin}/api/fleet-board/ensure`),
    );
    expect(ensure.status).toBe(401);

    expect(upstream.hits.length).toBe(hitsBefore);
  }).pipe(Effect.scoped),
);

it.live("登录了但没有机群权限时回 403，转发不触上游", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, {
        headers: { authorization: "Bearer fleet-board-noscope" },
      }),
    );
    expect(response.status).toBe(403);
    expect(upstream.hits).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.live("普通 GET 原样透传：状态码、内容和上游路径都对", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status?x=1`, authed),
    );
    expect(response.status).toBe(200);
    const body = (yield* response.json) as { ok: boolean; query: string };
    expect(body.ok).toBe(true);
    expect(body.query).toBe("?x=1");
    expect(upstream.hits.some((hit) => hit.url === "/api/status?x=1")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("POST 带体透传到上游", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.post(`${origin}/fleet-board/api/viewed`, {
        ...authed,
        body: HttpBody.uint8Array(
          new TextEncoder().encode(JSON.stringify({ at: "now" })),
          "application/json",
        ),
      }),
    );
    expect(response.status).toBe(204);
    expect(upstream.bodies).toContain(JSON.stringify({ at: "now" }));
    expect(upstream.hits.some((hit) => hit.method === "POST" && hit.url === "/api/viewed")).toBe(
      true,
    );
  }).pipe(Effect.scoped),
);

it.live("登录 cookie 和 authorization 不透给上游，上游的 set-cookie 不透回客户端", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, {
        headers: { authorization: TEST_AUTHORIZATION, cookie: "session=victim" },
      }),
    );
    expect(response.status).toBe(200);

    const hit = upstream.hits.find((entry) => entry.url === "/api/status");
    expect(hit).toBeDefined();
    expect(hit?.headers["authorization"]).toBeUndefined();
    expect(hit?.headers["cookie"]).toBeUndefined();

    // fetch hides set-cookie in Headers; a raw socket sees what a browser would receive.
    const rawHeaders = yield* Effect.promise(() => {
      const {
        promise,
        resolve,
        reject: rejectHeaders,
      } = Promise.withResolvers<NodeHttp.IncomingHttpHeaders>();
      const raw = NodeHttp.get(`${origin}/fleet-board/api/status`, {
        headers: { authorization: TEST_AUTHORIZATION },
      });
      raw.on("response", (message) => {
        message.resume();
        resolve(message.headers);
      });
      raw.on("error", rejectHeaders);
      return promise;
    });
    expect(rawHeaders["set-cookie"]).toBeUndefined();
    // The ticket rides in the request path, so an outbound link must never leak it as Referer.
    expect(rawHeaders["referrer-policy"]).toBe("no-referrer");
  }).pipe(Effect.scoped),
);

it.live("/fleet-board 重定向到带斜杠的地址", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client
      .execute(HttpClientRequest.get(`${origin}/fleet-board`, authed))
      // fetch follows redirects at the transport level; manual keeps the 308 visible.
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    expect(response.status).toBe(308);
    expect(response.headers.location).toBe("/fleet-board/");
  }).pipe(Effect.scoped),
);

it.live("EventSource 流式透传：数据先到不等连接结束，前端断开后上游连接也断", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/events`, authed),
    );
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers["cache-control"]).toContain("no-transform");

    // The fake writes one event immediately and never closes; receiving it proves streaming.
    const chunks = yield* Stream.runCollect(Stream.take(response.stream, 1));
    const text = new TextDecoder().decode(Array.from(chunks)[0]);
    expect(text).toContain("data: first");
    expect(upstream.sseRequestCount()).toBe(1);

    // runCollect returning means the consumer stopped early; the abort finalizer
    // must tear down the upstream connection too, or the board never goes idle.
    yield* Effect.promise(() => upstream.sseClose);
  }).pipe(Effect.scoped),
);
it.live("认不出看板身份时回 502，被代理的请求一次都到不了上游", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(
      listenUpstream({ appId: "squatter" }),
      (fixture) => closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(response.status).toBe(502);
    const body = (yield* response.json) as { error: { code: string } };
    expect(body.error.code).toBe("board_port_taken");
    // Only identity probes may reach the port; nothing the client asked for is forwarded.
    expect(upstream.hits.length).toBeGreaterThan(0);
    expect(upstream.hits.every((hit) => hit.url === "/api/health")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("认出身份后健康检查只探一次，后续转发复用缓存", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );

    const first = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(first.status).toBe(200);
    const second = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(second.status).toBe(200);

    expect(upstream.hits.filter((hit) => hit.url === "/api/health")).toHaveLength(1);
    expect(upstream.hits.filter((hit) => hit.url === "/api/status")).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.live("看板退出后转发失败会作废缓存，接手端口的冒充者只被探活", () =>
  Effect.gen(function* () {
    const board = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const port = nodePortOf(board.server);
    const { origin, client } = yield* serveFleetBoard(testBoardService(port));

    const first = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(first.status).toBe(200);

    // The board exits while idle; nothing invalidates the cache until a forwarding attempt fails.
    yield* closeServer(board.server);
    const dead = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(dead.status).toBe(502);
    const deadBody = (yield* dead.json) as { error: { code: string } };
    expect(deadBody.error.code).toBe("board_unreachable");

    const squatter = yield* Effect.acquireRelease(
      listenUpstream({ appId: "squatter", port }),
      (fixture) => closeServer(fixture.server),
    );
    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(response.status).toBe(502);
    const squatterBody = (yield* response.json) as { error: { code: string } };
    expect(squatterBody.error.code).toBe("board_port_taken");
    expect(squatter.hits.length).toBeGreaterThan(0);
    expect(squatter.hits.every((hit) => hit.url === "/api/health")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("身份缓存过期后重新探活，过期窗口里接手端口的冒充者被拦", () =>
  Effect.gen(function* () {
    const board = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const port = nodePortOf(board.server);
    const { origin, client } = yield* serveFleetBoard(testBoardService(port));

    const first = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(first.status).toBe(200);

    // Past the TTL the cached verdict no longer counts; the next forward re-probes the port.
    yield* TestClock.adjust(Duration.seconds(30));
    yield* closeServer(board.server);
    const squatter = yield* Effect.acquireRelease(
      listenUpstream({ appId: "squatter", port }),
      (fixture) => closeServer(fixture.server),
    );
    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(response.status).toBe(502);
    const expiredBody = (yield* response.json) as { error: { code: string } };
    expect(expiredBody.error.code).toBe("board_port_taken");
    expect(squatter.hits.length).toBeGreaterThan(0);
    expect(squatter.hits.every((hit) => hit.url === "/api/health")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("ensure 探到端口被占时同步清掉身份缓存，转发跟着拦下", () =>
  Effect.gen(function* () {
    const board = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const port = nodePortOf(board.server);
    const { origin, client } = yield* serveFleetBoard(testBoardService(port));

    const first = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(first.status).toBe(200);

    // The squatter takes the port before any forward fails, so only ensure's probe sees it.
    yield* closeServer(board.server);
    const squatter = yield* Effect.acquireRelease(
      listenUpstream({ appId: "squatter", port }),
      (fixture) => closeServer(fixture.server),
    );
    const ensureResponse = yield* client.execute(
      HttpClientRequest.post(`${origin}/api/fleet-board/ensure`, authed),
    );
    expect(ensureResponse.status).toBe(200);
    const ensured = (yield* ensureResponse.json) as { status: string };
    expect(ensured.status).toBe("port-taken");

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, authed),
    );
    expect(response.status).toBe(502);
    const ensuredBody = (yield* response.json) as { error: { code: string } };
    expect(ensuredBody.error.code).toBe("board_port_taken");
    expect(squatter.hits.every((hit) => hit.url === "/api/health")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("ensure 路由返回服务的结果", () =>
  Effect.gen(function* () {
    const ensureResult: FleetBoardEnsureResult = {
      status: "not-installed",
      detail: "测试原因",
      checkedAt: "2026-11-28T00:00:00.000Z",
    };
    const { origin, client } = yield* serveFleetBoard(
      Layer.succeed(FleetBoardService.FleetBoardService, {
        ensure: Effect.succeed(ensureResult),
        verifyIdentity: Effect.succeed("none" as const),
        invalidateIdentity: Effect.void,
        port: 1,
      }),
    );

    const response = yield* client.execute(
      HttpClientRequest.post(`${origin}/api/fleet-board/ensure`, authed),
    );
    expect(response.status).toBe(200);
    expect(yield* response.json).toEqual(ensureResult);

    // GET no longer matches: launching a process is a side effect, so ensure is POST-only.
    const getEnsure = yield* client.execute(
      HttpClientRequest.get(`${origin}/api/fleet-board/ensure`, authed),
    );
    expect(getEnsure.status).toBe(404);
  }).pipe(Effect.scoped),
);

it.live("路径里的机群票据通过真实验签后照样转发，票据不透给上游", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const { token } = yield* issueFleetBoardTicket(sessions);

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${token}/api/status`),
    );
    expect(response.status).toBe(200);
    // The token segment is local authentication material; it never crosses to the board.
    expect(upstream.hits.some((hit) => hit.url === "/api/status")).toBe(true);
    expect(upstream.hits.every((hit) => hit.url === undefined || !hit.url.includes(token))).toBe(
      true,
    );
  }).pipe(Effect.scoped),
);

it.live("票据当 Bearer 用在 /fleet-board 常规路径被拒，真实验签不当会话用", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const { token } = yield* issueFleetBoardTicket(sessions);

    const wrongPath = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/api/status`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(wrongPath.status).toBe(401);
    expect(upstream.hits.every((hit) => hit.url === "/api/health")).toBe(true);

    // A ticket presented as a session credential fails real verification: websocket-kind
    // tokens are never accepted as sessions anywhere on the server.
    const asSession = yield* Effect.flip(sessions.verify(token));
    expect(asSession._tag).toBe("InvalidSessionTokenPayloadError");
  }).pipe(Effect.scoped),
);

it.effect("过期的机群票据被 401，过期前同一个票据能转发", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const { token } = yield* issueFleetBoardTicket(sessions);

    const fresh = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${token}/api/status`),
    );
    expect(fresh.status).toBe(200);

    // Tickets carry the default five-minute TTL; past it the real verifier rejects them.
    yield* TestClock.adjust(Duration.minutes(5));
    const expired = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${token}/api/status`),
    );
    expect(expired.status).toBe(401);
    expect(upstream.hits.filter((hit) => hit.url === "/api/status")).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.live("非机群用途的票据和已撤销会话的票据都被 401，而机群票据能过", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const media = yield* issueFleetBoardTicket(sessions, { audience: "media" });
    const revoked = yield* issueFleetBoardTicket(sessions);
    yield* sessions.revoke(revoked.session.sessionId);

    const mediaResponse = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${media.token}/api/status`),
    );
    expect(mediaResponse.status).toBe(401);
    expect(((yield* mediaResponse.json) as { error: { code: string } }).error.code).toBe(
      "invalid_ticket",
    );

    const revokedResponse = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${revoked.token}/api/status`),
    );
    expect(revokedResponse.status).toBe(401);

    // A genuine fleet-board ticket passes in the same setup, so the 401s are the
    // audience mismatch and the revocation, not a missing ticket path.
    const valid = yield* issueFleetBoardTicket(sessions);
    const validResponse = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${valid.token}/api/status`),
    );
    expect(validResponse.status).toBe(200);
    expect(
      upstream.hits.every((hit) => hit.url === "/api/health" || hit.url === "/api/status"),
    ).toBe(true);
    expect(upstream.hits.some((hit) => hit.url === "/api/status")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("会话缺少机群读权限时票据被 403，票据本身有效也救不回来", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const { token } = yield* issueFleetBoardTicket(sessions, { scopes: [] });

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${token}/api/status`),
    );
    expect(response.status).toBe(403);
    expect(upstream.hits.every((hit) => hit.url === "/api/health")).toBe(true);
  }).pipe(Effect.scoped),
);

it.live("只读会话的票据写接口被 403，读写权限都全的票据才能写", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const { token } = yield* issueFleetBoardTicket(sessions, {
      scopes: [AuthOrchestrationReadScope],
    });

    const write = yield* client.execute(
      HttpClientRequest.post(`${origin}/fleet-board/t/${token}/api/viewed`),
    );
    expect(write.status).toBe(403);
    expect(upstream.hits.every((hit) => hit.url === "/api/health")).toBe(true);

    // Read still passes on the same read-only ticket, so the 403 is the write scope.
    const read = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${token}/api/status`),
    );
    expect(read.status).toBe(200);

    const full = yield* issueFleetBoardTicket(sessions, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const fullWrite = yield* client.execute(
      HttpClientRequest.post(`${origin}/fleet-board/t/${full.token}/api/viewed`),
    );
    expect(fullWrite.status).toBe(204);
    expect(upstream.hits.some((hit) => hit.method === "POST" && hit.url === "/api/viewed")).toBe(
      true,
    );
  }).pipe(Effect.scoped),
);

it.live("没有用途的旧票据进不了看板，同样会话签的机群票据照常能进", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const legacy = yield* issueFleetBoardTicket(sessions, { audience: null });

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${legacy.token}/api/status`),
    );
    expect(response.status).toBe(401);
    expect(((yield* response.json) as { error: { code: string } }).error.code).toBe(
      "invalid_ticket",
    );

    const valid = yield* issueFleetBoardTicket(sessions);
    const validResponse = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${valid.token}/api/status`),
    );
    expect(validResponse.status).toBe(200);
  }).pipe(Effect.scoped),
);

it.effect("续期过的票据过了签名过期时间照样转发，没续期过的照旧 401", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const renewed = yield* issueFleetBoardTicket(sessions);
    const lapsed = yield* issueFleetBoardTicket(sessions);

    // Renewal lands a minute before the signed expiry, like the embed's lead time,
    // so the extension reaches past the deadline instead of merely repeating it.
    yield* TestClock.adjust(Duration.minutes(4));
    yield* sessions.renewWebSocketToken(renewed.token, {
      sessionId: renewed.session.sessionId,
      audience: "fleet-board",
    });
    yield* TestClock.adjust(Duration.minutes(2));

    const extended = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${renewed.token}/api/status`),
    );
    expect(extended.status).toBe(200);

    const expired = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${lapsed.token}/api/status`),
    );
    expect(expired.status).toBe(401);
    expect(upstream.hits.filter((hit) => hit.url === "/api/status")).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect("已经过期的票据不能再续期，续期也只到会话活着为止", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const lapsed = yield* issueFleetBoardTicket(sessions);
    const revoked = yield* issueFleetBoardTicket(sessions);

    // The revoked token is renewed while it is still valid; revocation must still win
    // inside the extension window, not just after it would have ended anyway.
    yield* TestClock.adjust(Duration.minutes(4));
    yield* sessions.renewWebSocketToken(revoked.token, {
      sessionId: revoked.session.sessionId,
      audience: "fleet-board",
    });
    yield* TestClock.adjust(Duration.minutes(2));
    const renewal = yield* Effect.flip(
      sessions.renewWebSocketToken(lapsed.token, {
        sessionId: lapsed.session.sessionId,
        audience: "fleet-board",
      }),
    );
    expect(renewal._tag).toBe("WebSocketTokenExpiredError");

    yield* sessions.revoke(revoked.session.sessionId);

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${revoked.token}/api/status`),
    );
    expect(response.status).toBe(401);
  }).pipe(Effect.scoped),
);

it.effect("别的会话拿不走这张票据：跨会话续期被拒，票据本身不受影响", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const owner = yield* issueFleetBoardTicket(sessions);
    const intruder = yield* sessions.issue({ subject: "fleet-board-intruder" });

    const stolen = yield* Effect.flip(
      sessions.renewWebSocketToken(owner.token, {
        sessionId: intruder.sessionId,
        audience: "fleet-board",
      }),
    );
    expect(stolen._tag).toBe("UnknownWebSocketSessionError");

    // The owner's own renewal still succeeds, so a failed theft never burns the ticket.
    const own = yield* sessions.renewWebSocketToken(owner.token, {
      sessionId: owner.session.sessionId,
      audience: "fleet-board",
    });
    expect(own.expiresAt.epochMilliseconds).toBeGreaterThan(0);

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${owner.token}/api/status`),
    );
    expect(response.status).toBe(200);
  }).pipe(Effect.scoped),
);

it.effect("rpc 用途的票据续不了期，看板票据照旧能续", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { sessions } = yield* serveFleetBoard(testBoardService(nodePortOf(upstream.server)));
    const rpcTicket = yield* issueFleetBoardTicket(sessions, { audience: "rpc" });

    const rejected = yield* Effect.flip(
      sessions.renewWebSocketToken(rpcTicket.token, {
        sessionId: rpcTicket.session.sessionId,
        audience: "fleet-board",
      }),
    );
    expect(rejected._tag).toBe("UnknownWebSocketSessionError");

    const boardTicket = yield* issueFleetBoardTicket(sessions);
    const renewed = yield* sessions.renewWebSocketToken(boardTicket.token, {
      sessionId: boardTicket.session.sessionId,
      audience: "fleet-board",
    });
    expect(renewed.expiresAt.epochMilliseconds).toBeGreaterThan(0);
  }).pipe(Effect.scoped),
);

it.effect("续期有总寿命：连续续期也撑不过签发后十二小时，到墙后看板路 401", () =>
  Effect.gen(function* () {
    const upstream = yield* Effect.acquireRelease(listenUpstream(), (fixture) =>
      closeServer(fixture.server),
    );
    const { origin, client, sessions } = yield* serveFleetBoard(
      testBoardService(nodePortOf(upstream.server)),
    );
    const aged = yield* issueFleetBoardTicket(sessions);
    const renewInput = {
      sessionId: aged.session.sessionId,
      audience: "fleet-board" as const,
    };

    // Four-minute renewal steps mirror the embed's lead time: without a cap this
    // chain would keep the ticket acceptable for the session's whole thirty days.
    for (let step = 0; step < 180; step += 1) {
      yield* sessions.renewWebSocketToken(aged.token, renewInput);
      yield* TestClock.adjust(Duration.minutes(4));
    }
    // Time is now exactly twelve hours after minting. The last renewal at 11:56
    // clamped its five-minute TTL to the wall, so renewal and proxy both die here;
    // without the clamp the ticket would stay acceptable until 12:01.

    const rejected = yield* Effect.flip(sessions.renewWebSocketToken(aged.token, renewInput));
    expect(rejected._tag).toBe("WebSocketTokenExpiredError");

    const response = yield* client.execute(
      HttpClientRequest.get(`${origin}/fleet-board/t/${aged.token}/api/status`),
    );
    expect(response.status).toBe(401);
  }).pipe(Effect.scoped),
);

it.effect("续期表有上限：超过上限逐出最早到期那条，过期垃圾先于活条目被逐出", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const session = yield* sessions.issue({ subject: "fleet-board-cap-test" });
    const renewInput = { sessionId: session.sessionId, audience: "fleet-board" as const };
    const mintTicket = () =>
      sessions.issueWebSocketToken(session.sessionId, { audience: "fleet-board" });

    // Mints a second apart: the signature is a deterministic HMAC of the claims, so
    // two tickets minted in the same millisecond are byte-identical and would share
    // one renewal entry.
    const a = yield* mintTicket();
    yield* TestClock.adjust(Duration.seconds(1));
    const b = yield* mintTicket();
    yield* TestClock.adjust(Duration.seconds(1));
    const c = yield* mintTicket();

    // Staggered renewals give each extension a distinct deadline. a dies first, so a
    // cap eviction must pick exactly it and never the fresher entries.
    yield* TestClock.adjust(Duration.minutes(1));
    yield* sessions.renewWebSocketToken(a.token, renewInput);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* sessions.renewWebSocketToken(b.token, renewInput);
    yield* sessions.renewWebSocketToken(c.token, renewInput);
    // Time is now T+2m2s. The table held a (until T+6m2s) and b (T+7m1s), so inserting
    // c's entry crosses the cap of two and a's earliest-expiring extension is evicted.

    yield* TestClock.adjust(Duration.seconds(200));
    // Time is now T+5m22s: a's signed expiry (T+5m) passed. Without the eviction its
    // extension would carry it to T+6m2s; with it, only b (T+7m1s) and c (T+7m2s) survive.
    const evicted = yield* Effect.flip(sessions.verifyWebSocketToken(a.token));
    expect(evicted._tag).toBe("WebSocketTokenExpiredError");
    yield* sessions.verifyWebSocketToken(b.token);
    yield* sessions.verifyWebSocketToken(c.token);

    // Junk consumption: b's extension lapses while c's still holds, so the table sits
    // full at the cap with one expired entry. Renewing d consumes the dead entry; c
    // must survive this insert or the eviction evicts live entries while junk remains.
    yield* TestClock.adjust(Duration.seconds(99));
    // Time is now T+7m1s: b's extension ended here exactly, c's reaches T+7m2s.
    const d = yield* mintTicket();
    yield* sessions.renewWebSocketToken(d.token, renewInput);
    yield* sessions.verifyWebSocketToken(c.token);

    // With the junk consumed, the next overflow has nothing dead to drop, so the
    // live entry expiring earliest (c, at T+7m2s) is the one that goes.
    yield* TestClock.adjust(Duration.millis(500));
    const e = yield* mintTicket();
    yield* sessions.renewWebSocketToken(e.token, renewInput);
    // Time is now T+7m1.5s. The table held c (until T+7m2s) and d (T+12m1s); inserting
    // e crosses the cap and c's extension is evicted, killing c at once because its
    // signed expiry (T+5m2s) is long past.
    const crowdedOut = yield* Effect.flip(sessions.verifyWebSocketToken(c.token));
    expect(crowdedOut._tag).toBe("WebSocketTokenExpiredError");
    yield* sessions.verifyWebSocketToken(d.token);
    yield* sessions.verifyWebSocketToken(e.token);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(
        SessionStore.layerWith({ maxWebSocketRenewals: 2 }).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-fleet-board-cap-test-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
        ),
        TestClock.layer(),
      ),
    ),
  ),
);
