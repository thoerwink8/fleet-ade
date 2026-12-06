import { ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const openThreadWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_THREAD_WINDOW_CHANNEL,
  payload: ScopedThreadRef,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.threadWindow.open")(function* (threadRef) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.openThreadWindow(threadRef);
  }),
});
