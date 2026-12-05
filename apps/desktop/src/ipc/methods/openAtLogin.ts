import { DesktopOpenAtLoginStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopOpenAtLogin from "../../app/DesktopOpenAtLogin.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getOpenAtLoginState = makeIpcMethod({
  channel: IpcChannels.OPEN_AT_LOGIN_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopOpenAtLoginStateSchema,
  handler: Effect.fn("desktop.ipc.openAtLogin.getState")(function* () {
    return yield* (yield* DesktopOpenAtLogin.DesktopOpenAtLogin).state;
  }),
});

export const setOpenAtLogin = makeIpcMethod({
  channel: IpcChannels.OPEN_AT_LOGIN_SET_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopOpenAtLoginStateSchema,
  handler: Effect.fn("desktop.ipc.openAtLogin.set")(function* (enabled) {
    return yield* (yield* DesktopOpenAtLogin.DesktopOpenAtLogin).setEnabled(enabled);
  }),
});
