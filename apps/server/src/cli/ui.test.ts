import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command } from "effect/cli";

import { ownWindowPlan, uiCommand } from "./ui.ts";

const flags = {
  path: Option.none<string>(),
  width: Option.none<number>(),
  height: Option.none<number>(),
  colorScheme: Option.none<"light" | "dark">(),
};

it.effect("turns the flags of one shot into a plan, and checks them like any plan", () =>
  Effect.gen(function* () {
    expect(
      yield* ownWindowPlan({
        path: Option.some("/usage"),
        width: Option.some(820),
        height: Option.some(700),
        colorScheme: Option.some("dark"),
      }),
    ).toEqual({ paths: ["/usage"], widths: [820], height: 700, colorSchemes: ["dark"] });
    expect(yield* ownWindowPlan(flags)).toEqual({ paths: ["/"] });

    for (const bad of [
      { path: Option.some("//host") },
      { path: Option.some("https://host/") },
      { width: Option.some(5) },
      { height: Option.some(100_000) },
    ]) {
      const error = yield* Effect.flip(ownWindowPlan({ ...flags, ...bad }));
      expect(error.detail).toContain("Invalid option");
    }
  }),
);

// Through the command itself, so a handler that stops decoding is caught, not only the helper.
it.effect("t3 ui screenshot refuses out-of-range and off-app flags before any window starts", () =>
  Effect.gen(function* () {
    // A temporary T3 home: if decoding ever stops, the command looks for a server here and finds none,
    // instead of reading the real home, signing in to its database, or starting a browser.
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-ui-cli-",
    });
    const run = (args: ReadonlyArray<string>) =>
      Command.runWith(uiCommand, { version: "0.0.0" })([...args, "--base-dir", home]).pipe(
        Effect.flip,
      );
    const narrow = yield* run(["screenshot", "--width", "5", "--out", "unused.png"]);
    expect(String(narrow)).toContain("Expected a value between 240 and 4000");
    const offApp = yield* run(["screenshot", "--path", "//host", "--out", "unused.png"]);
    expect(String(offApp)).toContain("Invalid option");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))),
);
