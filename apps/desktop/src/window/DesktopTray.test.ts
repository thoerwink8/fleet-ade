import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as DesktopTray from "./DesktopTray.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

function setup(input: {
  readonly platform: NodeJS.Platform;
  readonly linuxHost?: boolean;
  readonly created?: boolean;
  readonly iconFound?: boolean;
}) {
  const calls: string[] = [];
  const shown: ElectronTray.ElectronTrayInput[] = [];
  const layer = Layer.effect(
    DesktopTray.DesktopTray,
    DesktopTray.makeWith(Effect.succeed(input.linuxHost ?? false)),
  ).pipe(
    Layer.provideMerge(DesktopState.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: input.platform,
          displayName: "Fleet ADE",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.succeed({
            ico: input.iconFound === false ? Option.none() : Option.some("icon.ico"),
            icns: Option.none(),
            png: Option.some("icon.png"),
          }),
        } as unknown as DesktopAssets.DesktopAssets["Service"]),
        Layer.succeed(ElectronApp.ElectronApp, {
          quit: Effect.sync(() => calls.push("quit")),
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Layer.succeed(ElectronTray.ElectronTray, {
          show: (trayInput) =>
            Effect.sync(() => {
              shown.push(trayInput);
              return input.created ?? true;
            }),
        }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          revealOrCreateMain: Effect.sync(() => calls.push("reveal")),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
      ),
    ),
  );
  return { calls, shown, layer };
}

describe("DesktopTray", () => {
  it.effect("shows a tray on Windows with open and quit, and marks it active", () => {
    const { calls, shown, layer } = setup({ platform: "win32" });
    return Effect.gen(function* () {
      const tray = yield* DesktopTray.DesktopTray;
      const state = yield* DesktopState.DesktopState;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* tray.install;
          assert.isTrue(yield* Ref.get(state.trayActive));
          assert.deepEqual(
            shown[0]?.items.map((item) => item.label),
            ["打开", "退出"],
          );
          assert.deepEqual(shown[0]?.iconPath, Option.some("icon.ico"));
          shown[0]?.items[0]?.onSelect();
          shown[0]?.onClick();
          shown[0]?.items[1]?.onSelect();
        }),
      );
      assert.isFalse(yield* Ref.get(state.trayActive), "the tray is gone with its scope");
      assert.deepEqual(calls, ["reveal", "reveal", "quit"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "macOS keeps its dock convention", platform: "darwin", linuxHost: true },
    { name: "Linux without a StatusNotifier host", platform: "linux", linuxHost: false },
    { name: "a tray icon that cannot be created", platform: "win32", created: false },
    { name: "a tray icon file that is missing", platform: "win32", iconFound: false },
  ] as const)("leaves the tray inactive so closing the window quits: $name", (options) => {
    const { layer } = setup(options);
    return Effect.gen(function* () {
      const tray = yield* DesktopTray.DesktopTray;
      const state = yield* DesktopState.DesktopState;
      yield* Effect.scoped(tray.install);
      assert.isFalse(yield* Ref.get(state.trayActive));
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows a tray on Linux when a StatusNotifier host is registered", () => {
    const { shown, layer } = setup({ platform: "linux", linuxHost: true });
    return Effect.gen(function* () {
      const tray = yield* DesktopTray.DesktopTray;
      const state = yield* DesktopState.DesktopState;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* tray.install;
          assert.isTrue(yield* Ref.get(state.trayActive));
          assert.deepEqual(shown[0]?.iconPath, Option.some("icon.png"));
        }),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves availability per platform", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* DesktopTray.resolveTrayAvailability("win32", Effect.succeed(false)));
      assert.isTrue(yield* DesktopTray.resolveTrayAvailability("linux", Effect.succeed(true)));
      assert.isFalse(yield* DesktopTray.resolveTrayAvailability("linux", Effect.succeed(false)));
      assert.isFalse(yield* DesktopTray.resolveTrayAvailability("darwin", Effect.succeed(true)));
    }),
  );
});
