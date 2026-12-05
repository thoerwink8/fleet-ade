import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { runningTurnTitles } from "./desktopRunningTurns.logic";
import { isClientHostEnvironment } from "./state/clientHostEnvironment";
import { environmentPresentations, environmentSummaries } from "./state/presentation";
import { hostEnvironmentIdAtom } from "./state/primaryEnvironment";
import { environmentThreadShells } from "./state/threads";

/**
 * Tells the desktop shell which sessions have a turn in progress on this computer, so quitting
 * can say what it would interrupt. Only environments hosted by this app count.
 */
export function startDesktopRunningTurnsReport(registry: AtomRegistry.AtomRegistry): () => void {
  const bridge = window.desktopBridge;
  if (bridge === undefined) return () => {};

  let last = "[]";
  const report = () => {
    const hostEnvironmentId = registry.get(hostEnvironmentIdAtom);
    const titles = registry
      .get(environmentSummaries.environmentIdsAtom)
      .flatMap((environmentId: EnvironmentId) =>
        isClientHostEnvironment(
          environmentId,
          hostEnvironmentId,
          registry.get(environmentPresentations.presentationAtom(environmentId))?.entry.target ??
            null,
          true,
        )
          ? runningTurnTitles(
              registry
                .get(environmentThreadShells.environmentThreadsAtom(environmentId))
                .map((thread) => presentThreadShell(environmentId, thread)),
            )
          : [],
      );
    const serialized = JSON.stringify(titles);
    if (serialized === last) return;
    last = serialized;
    void bridge.setRunningTurns(titles).catch(() => undefined);
  };

  const unsubscribers = new Map<EnvironmentId, () => void>();
  const sync = () => {
    const ids = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    for (const [environmentId, stop] of unsubscribers) {
      if (ids.has(environmentId)) continue;
      stop();
      unsubscribers.delete(environmentId);
    }
    for (const environmentId of ids) {
      if (unsubscribers.has(environmentId)) continue;
      unsubscribers.set(
        environmentId,
        registry.subscribe(environmentThreadShells.environmentThreadsAtom(environmentId), report),
      );
    }
    report();
  };
  const stopIds = registry.subscribe(environmentSummaries.environmentIdsAtom, sync, {
    immediate: true,
  });
  const stopHost = registry.subscribe(hostEnvironmentIdAtom, report);
  return () => {
    stopIds();
    stopHost();
    for (const stop of unsubscribers.values()) stop();
    unsubscribers.clear();
  };
}
