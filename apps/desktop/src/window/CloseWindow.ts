import type { CloseWindowBehavior } from "@t3tools/contracts";

export type CloseWindowOutcome = "default" | "hide" | "close";

export interface CloseWindowOptions {
  readonly platform: NodeJS.Platform;
  readonly isQuitting: () => boolean;
  /** True while a tray icon is up; without one a hidden window could not be brought back. */
  readonly isTrayActive: () => boolean;
  readonly readBehavior: () => Promise<CloseWindowBehavior>;
  readonly hide: () => void;
  /** Closes the window for real; the next close request must pass through. */
  readonly closeForReal: () => void;
}

/**
 * The close request of the main window. macOS keeps its own convention (the window closes, the
 * app stays), and a quit in progress must not be held back. Elsewhere the window is held until the
 * setting is read: "tray" hides it, "quit" lets it close so the last closed window ends the app.
 */
export function makeMainWindowCloseHandler(
  options: CloseWindowOptions,
): (event: { preventDefault: () => void }) => Promise<CloseWindowOutcome> {
  return async (event) => {
    if (options.platform === "darwin" || options.isQuitting() || !options.isTrayActive()) {
      return "default";
    }
    event.preventDefault();
    const behavior = await options.readBehavior().catch((): CloseWindowBehavior => "tray");
    if (behavior === "tray" && options.isTrayActive() && !options.isQuitting()) {
      options.hide();
      return "hide";
    }
    options.closeForReal();
    return "close";
  };
}
