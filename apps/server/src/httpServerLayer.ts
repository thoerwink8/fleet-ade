// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import type * as HttpServer from "effect/http/HttpServer";
import type { ServeError } from "effect/http/HttpServerError";

import * as ServerConfig from "./config.ts";
import {
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { acceptsPrivateNetworkConnection } from "./startupAccess.ts";

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;

/**
 * The HTTP server and the two HTTP support services, nothing else. `NodeHttpServer.layer` also
 * provides `NodeServices`, whose raw ChildProcessSpawner would win or lose against the server's
 * spawn-worker spawner depending on `provideMerge` order. The annotated output type keeps that
 * spawner (and the file, path, stdio and terminal services) out of this layer.
 */
export const layerHttpServer: Layer.Layer<
  HttpServer.HttpServer | HttpPlatform.HttpPlatform | Etag.Generator,
  ServeError,
  ServerConfig.ServerConfig
> = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return Layer.mergeAll(
      NodeHttpServer.layerServer(
        () => {
          const server = rejectRequestsUntilServing(
            keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
          );
          if (config.privateNetworkOnly) {
            server.on("connection", (socket) => {
              if (!acceptsPrivateNetworkConnection(socket)) {
                socket.destroy();
              }
            });
          }
          return server;
        },
        {
          host: config.host ?? "127.0.0.1",
          port: config.port,
          gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
          // Context takeover stays enabled (ws default) so the compression
          // window is shared across frames — that also makes small frames cheap
          // to compress, so no size threshold is set (ws only honors
          // `threshold` when context takeover is disabled).
          websocket: { perMessageDeflate: true },
        },
      ),
      NodeHttpPlatform.layer,
      Etag.layerWeak,
    );
  }),
);
