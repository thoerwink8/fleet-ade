import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const { logError: logConfirmationError } = makeComponentLogger("desktop-quit-confirmation");

const MAX_LISTED_TITLES = 8;
const CONFIRM_BUTTON = 0;
const CANCEL_BUTTON = 1;

export function quitConfirmationDialog(
  displayName: string,
  titles: ReadonlyArray<string>,
): Electron.MessageBoxOptions {
  const listed = titles.slice(0, MAX_LISTED_TITLES).map((title) => `· ${title}`);
  const hidden = titles.length - listed.length;
  return {
    type: "warning",
    title: displayName,
    message: `${titles.length} 个会话正在运行`,
    detail: [
      "退出后，下列会话正在运行的回合会被中断：",
      ...listed,
      ...(hidden > 0 ? [`…另有 ${hidden} 个`] : []),
    ].join("\n"),
    buttons: ["退出并中断", "取消"],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
  };
}

/**
 * Every in-app way to quit (menu, Ctrl+Q, tray, last window closing) ends in the app's
 * before-quit, which asks here. With no turn running it answers at once; a quit already under
 * way (signal, fatal startup error) is never held back.
 */
export const confirmQuit = Effect.fn("desktop.quitConfirmation.confirm")(function* () {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const dialog = yield* ElectronDialog.ElectronDialog;
  if (yield* Ref.get(state.quitting)) return true;
  const titles = yield* Ref.get(state.runningTurns);
  if (titles.length === 0) return true;
  return yield* dialog.showMessageBox(quitConfirmationDialog(environment.displayName, titles)).pipe(
    Effect.map((result) => result.response === CONFIRM_BUTTON),
    // A dialog that cannot show must not make the app impossible to quit.
    Effect.catchCause((cause) =>
      logConfirmationError("quit confirmation could not be shown; quitting", { cause }).pipe(
        Effect.as(true),
      ),
    ),
  );
});
