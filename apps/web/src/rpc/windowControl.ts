import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { windowControlSubscription } from "@t3tools/client-runtime/rpc";
import {
  UiCommandId,
  UiSettingsSection,
  type EnvironmentId,
  type WindowControlResult,
} from "@t3tools/contracts";
import { Clock, Effect, Queue, Stream } from "effect";
import type { AnyRouter } from "@tanstack/react-router";
import { connectionAtomRuntime } from "../connection/runtime";
import { windowControlConsent } from "../shortcuts/windowControlConsent";
import { dispatchMenuAction, hasMenuAction } from "../shortcuts/dispatcher";
import { captureWindow } from "./captureWindow";
import { appAtomRegistry } from "./atomRegistry";

const consentChanges = Stream.callback<boolean>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      Queue.offerUnsafe(queue, windowControlConsent.allowed);
      return windowControlConsent.subscribe((value) => Queue.offerUnsafe(queue, value));
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  ),
);

export function watchWindowControl(
  environmentId: EnvironmentId,
  router: AnyRouter,
  sidebarOpen: () => boolean,
) {
  const atom = connectionAtomRuntime.atom(
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        return registry.followStream(
          environmentId,
          windowControlSubscription(
            () => windowControlConsent.allowed,
            typeof window.desktopBridge?.capturePage === "function",
            consentChanges,
            Effect.fn("WindowControl.handle")(function* (request) {
              if (
                !windowControlConsent.allowed ||
                request.deadline <= (yield* Clock.currentTimeMillis)
              )
                return;
              const operation = request.operation;
              let result: typeof WindowControlResult.Type;
              switch (operation.kind) {
                case "screenshot": {
                  result = yield* Effect.promise(() => captureWindow(window.desktopBridge));
                  if (
                    !windowControlConsent.allowed ||
                    request.deadline <= (yield* Clock.currentTimeMillis)
                  )
                    return;
                  break;
                }
                case "list":
                  result = {
                    kind: "list",
                    commands: UiCommandId.literals.filter(hasMenuAction).map((id) => ({
                      id,
                      risk: "low" as const,
                      ...(id === "open-settings" ? { sections: UiSettingsSection.literals } : {}),
                    })),
                  };
                  break;
                case "run":
                  if (!hasMenuAction(operation.command)) return { kind: "unavailable" as const };
                  if (operation.command === "thread.open") {
                    const navigated = yield* Effect.promise(async () =>
                      dispatchMenuAction(operation.command, "cli", undefined, {
                        thread: operation.thread,
                        ...(operation.environment !== undefined
                          ? { environment: operation.environment }
                          : {}),
                      }),
                    );
                    if (navigated !== true) return { kind: "unavailable" as const };
                  } else {
                    const acted = yield* Effect.promise(async () =>
                      dispatchMenuAction(
                        operation.command,
                        "cli",
                        operation.command === "open-settings" ? operation.section : undefined,
                      ),
                    );
                    // A handler that reports false did nothing.
                    if (acted === false) return { kind: "unavailable" as const };
                  }
                  result = { kind: "run" };
                  break;
                case "state": {
                  const route = router.state.matches.at(-1)?.routeId ?? "/";
                  const settings = /^\/_chat\/settings(?:\/([^/$]+))?\/?$/.exec(route);
                  result = {
                    kind: "state",
                    route,
                    sidebarOpen: sidebarOpen(),
                    settingsOpen: settings !== null,
                    settingsSection: settings?.[1] ?? null,
                  };
                  break;
                }
              }
              return result;
            }),
          ),
        );
      }),
    ),
  );
  return appAtomRegistry.mount(atom);
}
