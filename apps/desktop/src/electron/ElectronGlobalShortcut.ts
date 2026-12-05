import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

export class ElectronGlobalShortcut extends Context.Service<
  ElectronGlobalShortcut,
  {
    /**
     * Registers a system-wide shortcut. False when the accelerator is malformed or another
     * application already holds it; Electron reports both the same way.
     */
    readonly register: (accelerator: string, onPress: () => void) => Effect.Effect<boolean>;
    readonly unregister: (accelerator: string) => Effect.Effect<void>;
    readonly unregisterAll: Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronGlobalShortcut") {}

/** @public */
export const make = ElectronGlobalShortcut.of({
  register: Effect.fn("ElectronGlobalShortcut.register")(function* (accelerator, onPress) {
    return yield* Effect.sync(() => {
      try {
        return Electron.globalShortcut.register(accelerator, onPress);
      } catch {
        return false;
      }
    });
  }),
  unregister: Effect.fn("ElectronGlobalShortcut.unregister")(function* (accelerator) {
    yield* Effect.sync(() => {
      try {
        Electron.globalShortcut.unregister(accelerator);
      } catch {
        // Nothing left to release.
      }
    });
  }),
  unregisterAll: Effect.sync(() => {
    try {
      Electron.globalShortcut.unregisterAll();
    } catch {
      // Nothing left to release.
    }
  }),
});

export const layer = Layer.succeed(ElectronGlobalShortcut, make);
