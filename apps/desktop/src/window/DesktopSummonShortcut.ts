import type { DesktopSummonShortcutResult, KeybindingShortcut } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronGlobalShortcut from "../electron/ElectronGlobalShortcut.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { toGlobalAccelerator } from "../electron/summonAccelerator.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-summon-shortcut");

export class DesktopSummonShortcut extends Context.Service<
  DesktopSummonShortcut,
  {
    /**
     * Makes `shortcut` the system-wide key that brings the window forward; null clears it. The
     * old key is released before the new one is taken. When the new key cannot be taken, the old
     * key is registered again, or nothing stays registered if that fails too.
     */
    readonly set: (
      shortcut: KeybindingShortcut | null,
    ) => Effect.Effect<DesktopSummonShortcutResult>;
    /**
     * Registers the key saved by the last successful `set`. Runs at start, before any window
     * exists, so a hidden launch already answers the key. The renderer then syncs from
     * keybindings.json, which wins.
     */
    readonly restore: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopSummonShortcut") {}

const make = Effect.gen(function* () {
  const globalShortcut = yield* ElectronGlobalShortcut.ElectronGlobalShortcut;
  const electronApp = yield* ElectronApp.ElectronApp;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const registered = yield* Ref.make<Option.Option<string>>(Option.none());
  const gate = yield* Semaphore.make(1);

  const onPress = () => {
    runFork(
      desktopWindow.summonMain.pipe(
        Effect.catchCause((cause) =>
          logWarning("could not bring the window forward", { cause: String(cause) }),
        ),
      ),
    );
  };

  const releaseAll = Effect.gen(function* () {
    yield* globalShortcut.unregisterAll;
    yield* Ref.set(registered, Option.none());
  });
  // Electron unregisters on quit by itself only in some versions; the docs ask the app to do it.
  yield* electronApp.on("will-quit", () => runFork(releaseAll));
  yield* Effect.addFinalizer(() => releaseAll);

  const apply = Effect.fn("desktop.summonShortcut.apply")(function* (
    shortcut: KeybindingShortcut | null,
  ): Effect.fn.Return<DesktopSummonShortcutResult> {
    const previous = yield* Ref.get(registered);
    if (shortcut === null) {
      if (Option.isSome(previous)) yield* globalShortcut.unregister(previous.value);
      yield* Ref.set(registered, Option.none());
      return { ok: true };
    }
    const accelerator = toGlobalAccelerator(shortcut);
    if (accelerator === null) {
      // Nothing was released, so a previous key keeps working.
      return { ok: false, reason: "unsupported", restored: Option.isSome(previous) };
    }
    if (Option.isSome(previous) && previous.value === accelerator) return { ok: true };

    if (Option.isSome(previous)) yield* globalShortcut.unregister(previous.value);
    if (yield* globalShortcut.register(accelerator, onPress)) {
      yield* Ref.set(registered, Option.some(accelerator));
      yield* logInfo("summon shortcut registered", { accelerator });
      return { ok: true };
    }
    yield* logInfo("summon shortcut could not be registered", { accelerator });
    const restored =
      Option.isSome(previous) && (yield* globalShortcut.register(previous.value, onPress));
    yield* Ref.set(registered, restored ? previous : Option.none());
    return { ok: false, reason: "in-use", restored };
  });

  return DesktopSummonShortcut.of({
    set: Effect.fn("desktop.summonShortcut.set")(function* (shortcut) {
      return yield* gate.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* apply(shortcut);
          // Only a key that registered, or a cleared one, becomes what the next start registers.
          if (result.ok) {
            yield* desktopSettings
              .setSummonShortcut(shortcut)
              .pipe(
                Effect.catch((error) =>
                  logWarning("could not save the summon shortcut", { message: error.message }),
                ),
              );
          }
          return result;
        }),
      );
    }),
    restore: Effect.gen(function* () {
      yield* gate.withPermits(1)(
        Effect.gen(function* () {
          const { summonShortcut } = yield* desktopSettings.get;
          if (summonShortcut === null) return;
          const result = yield* apply(summonShortcut);
          if (!result.ok) yield* logWarning("summon shortcut restore refused", result);
        }),
      );
    }).pipe(Effect.withSpan("desktop.summonShortcut.restore")),
  });
});

export const layer = Layer.effect(DesktopSummonShortcut, make);
