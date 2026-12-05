import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Startup health of the primary local backend, read by the startup recovery window. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    /** True while a tray icon is up, so closing the window can hide it instead of quitting. */
    readonly trayActive: Ref.Ref<boolean>;
    /** True for a launch by the login item: no window opens until the user asks for one. */
    readonly startHidden: Ref.Ref<boolean>;
    /** Epoch ms until which a macOS activate right after a login launch opens nothing (0: none). */
    readonly ignoreActivateUntil: Ref.Ref<number>;
    /** Titles of the sessions with a turn in progress, as last reported by the renderer. */
    readonly runningTurns: Ref.Ref<ReadonlyArray<string>>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  quitting: Ref.make(false),
  trayActive: Ref.make(false),
  startHidden: Ref.make(false),
  ignoreActivateUntil: Ref.make(0),
  runningTurns: Ref.make<ReadonlyArray<string>>([]),
  primaryBackendStartup: SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" }),
});

export const layer = Layer.effect(DesktopState, make);
