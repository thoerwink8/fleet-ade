import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopState from "../../app/DesktopState.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const RunningTurnTitles = Schema.Array(Schema.String.check(Schema.isMaxLength(500))).check(
  Schema.isMaxLength(1000),
);

export const setRunningTurns = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_RUNNING_TURNS_CHANNEL,
  payload: RunningTurnTitles,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.runningTurns.set")(function* (titles) {
    const state = yield* DesktopState.DesktopState;
    yield* Ref.set(state.runningTurns, titles);
  }),
});
