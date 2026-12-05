import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Titles of the sessions with a turn in progress; quitting the desktop app interrupts exactly these. */
export function runningTurnTitles(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "title" | "runtime" | "archivedAt">>,
): ReadonlyArray<string> {
  return threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.runtime !== null &&
        RUNNING_STATUSES.has(thread.runtime.status),
    )
    .map((thread) => thread.title.trim() || "未命名会话");
}
