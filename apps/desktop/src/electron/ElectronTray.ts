import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";

export interface ElectronTrayInput {
  readonly tooltip: string;
  readonly iconPath: Option.Option<string>;
  readonly items: ReadonlyArray<{ readonly label: string; readonly onSelect: () => void }>;
  readonly onClick: () => void;
}

export class ElectronTray extends Context.Service<
  ElectronTray,
  {
    /** Shows a tray icon until the scope closes. Returns false when the icon could not be created. */
    readonly show: (input: ElectronTrayInput) => Effect.Effect<boolean, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronTray") {}

const TRAY_ICON_SIZE = 32;

/** @public */
export const make = ElectronTray.of({
  show: Effect.fn("ElectronTray.show")(function* (input) {
    const created = yield* Effect.acquireRelease(
      Effect.sync(() => {
        try {
          // An icon that did not load would be an invisible tray the window could be lost in.
          if (Option.isNone(input.iconPath)) return Option.none<Electron.Tray>();
          const image = Electron.nativeImage
            .createFromPath(input.iconPath.value)
            .resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
          if (image.isEmpty()) return Option.none<Electron.Tray>();
          const tray = new Electron.Tray(image);
          tray.setToolTip(input.tooltip);
          tray.setContextMenu(
            Electron.Menu.buildFromTemplate(
              input.items.map((item) => ({ label: item.label, click: () => item.onSelect() })),
            ),
          );
          tray.on("click", () => input.onClick());
          return Option.some(tray);
        } catch {
          return Option.none<Electron.Tray>();
        }
      }),
      (tray) =>
        Effect.sync(() => {
          if (Option.isSome(tray) && !tray.value.isDestroyed()) tray.value.destroy();
        }),
    );
    return Option.isSome(created);
  }),
});

export const layer = Layer.succeed(ElectronTray, make);
