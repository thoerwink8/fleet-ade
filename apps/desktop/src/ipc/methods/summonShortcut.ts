import { KeybindingShortcut } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopSummonShortcut from "../../window/DesktopSummonShortcut.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const SummonShortcutResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.Literals(["unsupported", "in-use"]),
    restored: Schema.Boolean,
  }),
]);

export const setSummonShortcut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_SUMMON_SHORTCUT_CHANNEL,
  payload: Schema.NullOr(KeybindingShortcut),
  result: SummonShortcutResult,
  handler: Effect.fn("desktop.ipc.summonShortcut.set")(function* (shortcut) {
    const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
    return yield* summon.set(shortcut);
  }),
});
