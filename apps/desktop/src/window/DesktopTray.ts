import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import { isLinuxTrayAvailable } from "../electron/LinuxTray.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const { logInfo: logTrayInfo } = makeComponentLogger("desktop-tray");

/**
 * Where a tray exists: Windows always has one, Linux only with a StatusNotifier host, and macOS
 * keeps its dock convention (closing the window leaves the app running) without one.
 */
export const resolveTrayAvailability = (
  platform: NodeJS.Platform,
  linuxHostAvailable: Effect.Effect<boolean>,
): Effect.Effect<boolean> =>
  platform === "win32"
    ? Effect.succeed(true)
    : platform === "linux"
      ? linuxHostAvailable
      : Effect.succeed(false);

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    /** Shows the tray icon for the life of the scope and marks it active for the close-window path. */
    readonly install: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

export const makeWith = Effect.fn("desktop.tray.make")(function* (
  linuxHostAvailable: Effect.Effect<boolean>,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTray = yield* ElectronTray.ElectronTray;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const open = () => {
    runFork(desktopWindow.revealOrCreateMain.pipe(Effect.ignoreCause));
  };

  return DesktopTray.of({
    install: Effect.gen(function* () {
      if (!(yield* resolveTrayAvailability(environment.platform, linuxHostAvailable))) {
        yield* logTrayInfo("tray unavailable; closing the window quits", {
          platform: environment.platform,
        });
        return;
      }
      const icons = yield* assets.iconPaths;
      const iconPath = environment.platform === "win32" ? icons.ico : icons.png;
      if (Option.isNone(iconPath)) {
        yield* logTrayInfo("tray icon file not found; closing the window quits");
        return;
      }
      const shown = yield* electronTray.show({
        tooltip: environment.displayName,
        iconPath,
        items: [
          { label: "打开", onSelect: open },
          { label: "退出", onSelect: () => runFork(electronApp.quit) },
        ],
        onClick: open,
      });
      if (!shown) {
        yield* logTrayInfo("tray icon could not be created; closing the window quits");
        return;
      }
      yield* Ref.set(state.trayActive, true);
      yield* Effect.addFinalizer(() => Ref.set(state.trayActive, false));
    }).pipe(Effect.withSpan("desktop.tray.install")),
  });
});

/** @public */
export const make = makeWith(isLinuxTrayAvailable());

export const layer = Layer.effect(DesktopTray, make);
