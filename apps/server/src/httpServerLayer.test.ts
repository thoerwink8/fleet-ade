import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpServer from "effect/http/HttpServer";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "./config.ts";
import { layerHttpServer } from "./httpServerLayer.ts";

describe("layerHttpServer", () => {
  // The type annotation on layerHttpServer is the compile-time guard; this builds the real layer and
  // checks what it hands to the layers around it, so a spawner leaking back in turns it red.
  it.live("provides the HTTP services and no process spawner or platform services", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        layerHttpServer.pipe(
          Layer.provide(
            Layer.effect(
              ServerConfig.ServerConfig,
              Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, port: 0 })),
            ).pipe(
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-http-server-layer-" }),
              ),
            ),
          ),
        ),
      );
      expect(Context.getOrUndefined(context, HttpServer.HttpServer)).toBeDefined();
      expect(Context.getOrUndefined(context, HttpPlatform.HttpPlatform)).toBeDefined();
      expect(Context.getOrUndefined(context, Etag.Generator)).toBeDefined();
      expect(Context.getOrUndefined(context, ChildProcessSpawner)).toBeUndefined();
      expect(Context.getOrUndefined(context, FileSystem.FileSystem)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
