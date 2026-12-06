// Adapted from pingdotgg/t3code (MIT): https://github.com/pingdotgg/t3code/pull/37947
// @effect-diagnostics nodeBuiltinImport:off -- real loopback listeners exercise the transport.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void, host = "127.0.0.1") =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const { promise, resolve } = Promise.withResolvers<{
        server: NodeNet.Server;
        sockets: Set<NodeNet.Socket>;
      }>();
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer((socket) => {
        sockets.add(socket);
        onConnection(socket);
      });
      server.listen(0, host, () => resolve({ server, sockets }));
      return promise;
    }),
    ({ server, sockets }) =>
      Effect.promise(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        return promise;
      }),
  ).pipe(Effect.map(({ server }) => (server.address() as NodeNet.AddressInfo).port));

const serve = (enabled = true, invalidated: Effect.Effect<void> = Effect.never) =>
  Effect.gen(function* () {
    const current = yield* Ref.make({ ...DEFAULT_SERVER_SETTINGS, enablePreviewTunnel: enabled });
    const changes = yield* PubSub.unbounded<ServerSettings>();
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(PreviewTunnel.layer),
        Layer.provide(
          Layer.mock(ServerSettingsService)({
            getSettings: Ref.get(current),
            subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
          }),
        ),
        Layer.provide(
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "preview-test",
            legacyCookieName: undefined,
            awaitInvalidation: () => invalidated,
          }),
        ),
        Layer.provide(
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            authenticateWebSocketUpgrade: (request) =>
              request.url.includes("auth=missing")
                ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
                : Effect.succeed({
                    sessionId: AuthSessionId.make("preview-test"),
                    subject: "test",
                    method: "bearer-access-token",
                    scopes: request.url.includes("auth=reader") ? [] : [AuthTerminalOperateScope],
                  }),
          }),
        ),
      ),
    );
    const address = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    return {
      origin: `ws://${address.host}`,
      port: Number(address.port),
      disable: Ref.updateAndGet(current, (settings) => ({
        ...settings,
        enablePreviewTunnel: false,
      })).pipe(Effect.flatMap((settings) => PubSub.publish(changes, settings))),
    };
  });

const open = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (client) => Effect.sync(() => client.terminate()),
  );
const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(() => {
    const { promise, resolve, reject } = Promise.withResolvers<{
      status: number | undefined;
      disabled: boolean;
      port: boolean;
    }>();
    client.on("unexpected-response", (_request, response) =>
      resolve({
        status: response.statusCode,
        disabled: response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
        port: response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
      }),
    );
    client.on("open", () => reject(new Error("tunnel unexpectedly opened")));
    client.on("error", reject);
    return promise;
  });

it.live("transfers bytes in both directions over IPv4 loopback", () =>
  Effect.gen(function* () {
    const upstream = yield* listen((socket) => {
      socket.on("data", (chunk) => socket.write(chunk));
    });
    const tunnel = yield* serve();
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${upstream}`);
    const received = yield* Effect.promise(() => {
      const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
      client.on("error", reject);
      client.on("open", () => client.send(Buffer.from([0, 1, 255])));
      client.on("message", (data: Buffer) => resolve(data));
      return promise;
    });
    expect([...received]).toEqual([0, 1, 255]);
  }),
);

it.live("falls back to IPv6 loopback when IPv4 has no listener", () =>
  Effect.gen(function* () {
    const upstream = yield* listen(
      (socket) => socket.on("data", (chunk) => socket.write(chunk)),
      "::1",
    );
    const tunnel = yield* serve();
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${upstream}`);
    const received = yield* Effect.promise(() => {
      const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
      client.once("error", reject);
      client.once("open", () => client.send(Buffer.from("ipv6")));
      client.once("message", (data: Buffer) => resolve(data));
      return promise;
    });
    expect(received.toString()).toBe("ipv6");
  }),
);

it.live.each(["", "0", "65536", "-1", "1.5", "1e3", "0x50", "abc"])(
  "rejects invalid port %s",
  (port) =>
    Effect.gen(function* () {
      const tunnel = yield* serve();
      const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${port}`);
      expect((yield* refusal(client)).status).toBe(400);
    }),
);

it.effect.each([
  { auth: "missing", status: 401 },
  { auth: "reader", status: 403 },
] as const)("rejects $auth authentication before dialing", ({ auth, status }) =>
  Effect.gen(function* () {
    let connections = 0;
    const upstream = yield* listen((socket) => {
      connections++;
      socket.destroy();
    });
    const tunnel = yield* serve();
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${upstream}&auth=${auth}`);
    expect((yield* refusal(client)).status).toBe(status);
    expect(connections).toBe(0);
  }),
);

it.live("refuses the server's own port and a disabled tunnel", () =>
  Effect.gen(function* () {
    const tunnel = yield* serve();
    const self = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${tunnel.port}`);
    expect(yield* refusal(self)).toEqual({ status: 403, disabled: false, port: true });
    yield* tunnel.disable;
    const disabled = yield* open(`${tunnel.origin}/api/preview/tunnel?port=12345`);
    expect(yield* refusal(disabled)).toEqual({ status: 403, disabled: true, port: false });
  }),
);

it.live.each(["disable", "revoke"] as const)("closes existing connections on %s", (action) =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const revoked = yield* Deferred.make<void>();
    const tunnel = yield* serve(true, Deferred.await(revoked));
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${upstream}`);
    const opened = Promise.withResolvers<void>();
    client.once("open", opened.resolve);
    client.once("error", opened.reject);
    yield* Effect.promise(() => opened.promise);
    const closed = Promise.withResolvers<void>();
    client.once("close", () => closed.resolve());
    if (action === "disable") yield* tunnel.disable;
    else yield* Deferred.succeed(revoked, undefined);
    yield* Effect.promise(() => Promise.all([closed.promise, upstreamClosed.promise]));
  }),
);

it.live("never dials a port that listens only on a non-loopback address", () =>
  Effect.gen(function* () {
    const external = Object.values(NodeOS.networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
    // A machine without a LAN address has nothing to prove here.
    if (external === undefined) return;
    let connections = 0;
    const upstream = yield* listen((socket) => {
      connections++;
      socket.destroy();
    }, external);
    const tunnel = yield* serve();
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=${upstream}`);
    expect((yield* refusal(client)).status).toBe(502);
    expect(connections).toBe(0);
  }),
);

it.effect.each([
  { name: "below the limit", writableLength: 1024, destroyed: false, waits: false },
  { name: "above the limit", writableLength: 4 * 1024 * 1024, destroyed: false, waits: true },
  {
    name: "above the limit but destroyed",
    writableLength: 4 * 1024 * 1024,
    destroyed: true,
    waits: false,
  },
])("applies backpressure to the client socket $name", ({ writableLength, destroyed, waits }) =>
  Effect.gen(function* () {
    const connection = Object.assign(new NodeEvents.EventEmitter(), { writableLength, destroyed });
    const wait = PreviewTunnel.drained(connection as unknown as NodeNet.Socket).pipe(
      Effect.timeoutOption("1 second"),
    );
    const stalled = yield* Effect.forkChild(wait);
    yield* TestClock.adjust("1 second");
    expect(Option.isNone(yield* Fiber.join(stalled))).toBe(waits);
    if (!waits) return;
    const released = yield* Effect.forkChild(wait);
    yield* TestClock.adjust("500 millis");
    connection.emit("drain");
    expect(Option.isSome(yield* Fiber.join(released))).toBe(true);
    expect(connection.listenerCount("drain")).toBe(0);
  }),
);

it.live("defaults older stored settings to disabled", () =>
  Effect.gen(function* () {
    const tunnel = yield* serve(false);
    const client = yield* open(`${tunnel.origin}/api/preview/tunnel?port=12345`);
    expect((yield* refusal(client)).disabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.enablePreviewTunnel).toBe(false);
  }),
);
