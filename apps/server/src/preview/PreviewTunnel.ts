// Adapted from pingdotgg/t3code (MIT):
// https://github.com/pingdotgg/t3code/pull/37947
// https://github.com/pingdotgg/t3code/pull/39415
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { AuthTerminalOperateScope } from "@t3tools/contracts";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const PREVIEW_TUNNEL_PORT_REFUSED_HEADER = "x-t3-tunnel-port-refused";
export const PREVIEW_TUNNEL_DISABLED_HEADER = "x-t3-tunnel-disabled";

class PreviewTunnelDisabledError extends Schema.TaggedError<PreviewTunnelDisabledError>()(
  "PreviewTunnelDisabledError",
  {},
) {}
class PreviewTunnelPortRefusedError extends Schema.TaggedError<PreviewTunnelPortRefusedError>()(
  "PreviewTunnelPortRefusedError",
  {},
) {}
class PreviewTunnelConnectError extends Schema.TaggedError<PreviewTunnelConnectError>()(
  "PreviewTunnelConnectError",
  { cause: Schema.Defect() },
) {}

export class PreviewTunnel extends Context.Service<
  PreviewTunnel,
  {
    readonly connect: (input: {
      readonly port: number;
      readonly servedPort: number | undefined;
    }) => Effect.Effect<
      { readonly reader: Socket.Reader; readonly writer: Socket.Writer },
      PreviewTunnelDisabledError | PreviewTunnelPortRefusedError | PreviewTunnelConnectError,
      Scope.Scope
    >;
    readonly watchTurnedOff: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  }
>()("t3/preview/PreviewTunnel") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const watchTurnedOff = settings.subscribeChanges.pipe(
    Effect.map((changes) =>
      changes.pipe(
        Stream.filter((value) => !value.enablePreviewTunnel),
        Stream.runHead,
        Effect.flatMap((change) => (Option.isSome(change) ? Effect.void : Effect.never)),
      ),
    ),
  );
  // Both attempts belong to the same connect span.
  const dial = Effect.fnUntraced(function* (host: string, port: number) {
    const socket = yield* NodeSocket.makeNet({ host, port, openTimeout: "5 seconds" });
    return { reader: yield* socket.reader, writer: yield* socket.writer };
  });
  const connect: PreviewTunnel["Service"]["connect"] = Effect.fn("PreviewTunnel.connect")(
    function* ({ port, servedPort }) {
      if (
        !(yield* settings.getSettings.pipe(
          Effect.map((value) => value.enablePreviewTunnel),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        return yield* new PreviewTunnelDisabledError();
      }
      if (port === servedPort) return yield* new PreviewTunnelPortRefusedError();
      return yield* dial("127.0.0.1", port).pipe(
        Effect.catch(() => dial("::1", port)),
        Effect.mapError((cause) => new PreviewTunnelConnectError({ cause })),
      );
    },
  );
  return PreviewTunnel.of({ connect, watchTurnedOff });
});
export const layer = Layer.effect(PreviewTunnel, make);

export const drained = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.writableLength <= 1024 * 1024 || connection.destroyed)
      return resume(Effect.void);
    const stop = () => connection.off("drain", done).off("close", done);
    const done = () => {
      stop();
      resume(Effect.void);
    };
    connection.on("drain", done).on("close", done);
    return Effect.sync(stop);
  });

// Pumping is per chunk and runs for the lifetime of the connection.
const pump = Effect.fnUntraced(function* (
  reader: Socket.Reader,
  writer: Socket.Writer,
  backpressure: Effect.Effect<void> = Effect.void,
) {
  while (true) {
    yield* writer.writeAll(yield* reader.pull);
    yield* backpressure;
  }
});

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const rawPort = Option.getOrUndefined(url)?.searchParams.get("port");
  const port = rawPort != null && /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const result = yield* Effect.result(auth.authenticateWebSocketUpgrade(request, "rpc"));
  if (result._tag === "Failure") {
    return HttpServerResponse.text("Unauthorized", {
      status: EnvironmentAuth.isServerAuthCredentialError(result.failure) ? 401 : 503,
    });
  }
  const session = result.success;
  if (!session.scopes.includes(AuthTerminalOperateScope))
    return HttpServerResponse.text("Forbidden", { status: 403 });
  const sessions = yield* SessionStore.SessionStore;
  const tunnel = yield* PreviewTunnel;
  const connection = NodeHttpServerRequest.toIncomingMessage(request).socket;
  return yield* Effect.gen(function* () {
    const turnedOff = yield* tunnel.watchTurnedOff;
    const upstream = yield* tunnel.connect({ port, servedPort: connection.localPort });
    const client = yield* request.upgrade;
    const clientReader = yield* client.reader;
    const clientWriter = yield* client.writer;
    yield* Effect.raceFirst(
      Effect.raceFirst(
        pump(upstream.reader, clientWriter, drained(connection)),
        pump(clientReader, upstream.writer),
      ),
      Effect.raceFirst(
        sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
        turnedOff,
      ),
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      PreviewTunnelDisabledError: () =>
        Effect.succeed(
          HttpServerResponse.text("Preview tunnel disabled", {
            status: 403,
            headers: { [PREVIEW_TUNNEL_DISABLED_HEADER]: "1" },
          }),
        ),
      PreviewTunnelPortRefusedError: () =>
        Effect.succeed(
          HttpServerResponse.text("Port refused", {
            status: 403,
            headers: { [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1" },
          }),
        ),
      PreviewTunnelConnectError: () =>
        Effect.succeed(
          HttpServerResponse.text("Loopback connection failed", {
            status: 502,
            headers: { [PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1" },
          }),
        ),
    }),
  );
});
export const routeLayer = HttpRouter.add("GET", "/api/preview/tunnel", handler);
