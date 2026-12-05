import type { DesktopOpenAtLoginState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-open-at-login");

/**
 * macOS may send an activate event while a login launch is still starting, which would build the
 * window the launch meant to leave closed. Activates in this window after such a launch are
 * ignored; a Dock click after it opens the window.
 */
export const LOGIN_ACTIVATE_GRACE_MS = 10_000;

/** The login item starts the app with this argument; a manual launch never carries it. */
const LOGIN_LAUNCH_ARG = "--hidden";

/**
 * Why the login item cannot be managed from here. Linux has no login item API in Electron, a
 * development build would register its checkout path, and a portable build runs from a folder the
 * user may move or delete.
 */
export const resolveUnavailable = (input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly portable: boolean;
}): DesktopOpenAtLoginState["unavailable"] =>
  input.platform !== "win32" && input.platform !== "darwin"
    ? "platform"
    : !input.isPackaged
      ? "unpackaged"
      : input.portable
        ? "portable"
        : null;

/**
 * The operating system's answer, not a stored preference. Windows keeps a Run entry that Task
 * Manager can deactivate; macOS 13 and later report an approval status the user changes in System
 * Settings. Either way an item the user switched off there reads as off.
 */
export const isLoginItemEnabled = (
  platform: NodeJS.Platform,
  item: Partial<
    Pick<Electron.LoginItemSettings, "openAtLogin" | "status" | "executableWillLaunchAtLogin">
  >,
): boolean => {
  if (platform === "darwin") {
    return typeof item.status === "string" ? item.status === "enabled" : item.openAtLogin === true;
  }
  return item.openAtLogin === true && item.executableWillLaunchAtLogin !== false;
};

/**
 * Whether the window stays unopened for a launch by the login item. It needs a way back that does
 * not depend on the window: the tray icon, or the Dock on macOS. Without one the window opens as
 * usual, because a running app nobody can find would be worse than a window at login.
 */
export const resolveStartHidden = (input: {
  readonly launchedAtLogin: boolean;
  readonly platform: NodeJS.Platform;
  readonly trayActive: boolean;
}): boolean => input.launchedAtLogin && (input.trayActive || input.platform === "darwin");

export class DesktopOpenAtLogin extends Context.Service<
  DesktopOpenAtLogin,
  {
    readonly state: Effect.Effect<DesktopOpenAtLoginState>;
    /** Applies the choice, then reads the system back so a refused change shows as it is. */
    readonly setEnabled: (enabled: boolean) => Effect.Effect<DesktopOpenAtLoginState>;
    /** Decides, once the tray is known, whether this launch opens without a window. */
    readonly applyLaunchMode: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopOpenAtLogin") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const desktopState = yield* DesktopState.DesktopState;
  const processEnvironment = yield* HostProcess.Environment;
  const processArguments = yield* HostProcess.Arguments;

  const platform = environment.platform;
  const unavailable = resolveUnavailable({
    platform,
    isPackaged: environment.isPackaged,
    // electron-builder's portable target sets this for the unpacked copy it runs.
    portable: Boolean(processEnvironment.PORTABLE_EXECUTABLE_FILE),
  });
  // Windows matches the Run entry by its arguments, so reads and writes must pass the same ones.
  const loginItemOptions = platform === "win32" ? { args: [LOGIN_LAUNCH_ARG] } : {};

  const readEnabled = electronApp
    .getLoginItemSettings(loginItemOptions)
    .pipe(Effect.map((item) => isLoginItemEnabled(platform, item)));

  const state: Effect.Effect<DesktopOpenAtLoginState> =
    unavailable !== null
      ? Effect.succeed({ enabled: false, unavailable })
      : readEnabled.pipe(
          Effect.catchCause((cause) =>
            logWarning("could not read the login item", { cause: String(cause) }).pipe(
              Effect.as(false),
            ),
          ),
          Effect.map((enabled) => ({ enabled, unavailable })),
        );

  return DesktopOpenAtLogin.of({
    state,
    setEnabled: Effect.fn("DesktopOpenAtLogin.setEnabled")(function* (enabled: boolean) {
      if (unavailable === null) {
        yield* electronApp
          .setLoginItemSettings({ openAtLogin: enabled, ...loginItemOptions })
          .pipe(
            Effect.catchCause((cause) =>
              logWarning("could not change the login item", { enabled, cause: String(cause) }),
            ),
          );
      }
      return yield* state;
    }),
    applyLaunchMode: Effect.gen(function* () {
      const openedByMacLoginItem =
        platform === "darwin" &&
        (yield* electronApp.getLoginItemSettings().pipe(
          Effect.map((item) => item.wasOpenedAtLogin === true),
          Effect.catchCause(() => Effect.succeed(false)),
        ));
      const openedByLoginItem = openedByMacLoginItem || processArguments.includes(LOGIN_LAUNCH_ARG);
      const startHidden = resolveStartHidden({
        launchedAtLogin: openedByLoginItem,
        platform,
        trayActive: yield* Ref.get(desktopState.trayActive),
      });
      yield* Ref.set(desktopState.startHidden, startHidden);
      if (startHidden && openedByMacLoginItem) {
        yield* Ref.set(
          desktopState.ignoreActivateUntil,
          (yield* Clock.currentTimeMillis) + LOGIN_ACTIVATE_GRACE_MS,
        );
      }
      if (openedByLoginItem) {
        yield* logInfo(
          startHidden
            ? "started at login; the window stays closed until opened"
            : "started at login without a tray or Dock; opening the window",
          { platform },
        );
      }
    }),
  });
});

export const layer = Layer.effect(DesktopOpenAtLogin, make);
