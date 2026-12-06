import { MAX_AUTO_ARCHIVE_AFTER_DAYS, MIN_AUTO_ARCHIVE_AFTER_DAYS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ProjectionAutoArchiveFacts } from "./ProjectionStore.ts";

export const AUTO_ARCHIVE_DAY_MS = 24 * 60 * 60 * 1_000;

/** Whole days within the setting's range, else null (off). Settings reach here already decoded, but a fake or a hand edit must not archive on a bad number. */
export function resolveAutoArchiveAfterDays(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_AUTO_ARCHIVE_AFTER_DAYS &&
    value <= MAX_AUTO_ARCHIVE_AFTER_DAYS
    ? value
    : null;
}

function millis(value: DateTime.Utc | null): number | null {
  return value === null ? null : DateTime.toEpochMillis(value);
}

/**
 * The latest sign the thread is in use: creation, the last unarchive or explicit snooze wake,
 * the last user-role message and the last run request, start or completion. Idle-compaction turns are left out by the
 * projection read, so the server's own `/compact` never keeps a thread alive.
 */
export function autoArchiveActivityMs(facts: ProjectionAutoArchiveFacts): number {
  return Math.max(
    DateTime.toEpochMillis(facts.createdAt),
    ...[
      facts.unarchivedAt,
      facts.lastSnoozeWakeAt,
      facts.latestUserMessageAt,
      facts.latestRunRequestedAt,
      facts.latestRunStartedAt,
      facts.latestRunCompletedAt,
    ].flatMap((value) => {
      const ms = millis(value);
      return ms === null ? [] : [ms];
    }),
  );
}

/** Idle strictly before `idleBeforeMs`, with nothing running, awaiting an answer, pinned or snoozed. */
export function isAutoArchiveEligible(
  facts: ProjectionAutoArchiveFacts,
  nowMs: number,
  idleBeforeMs: number,
): boolean {
  if (facts.pinnedAt !== null) return false;
  if (facts.hasLiveRun || facts.hasPendingRuntimeRequest || facts.hasActiveDelegatedTask)
    return false;
  const snoozedUntilMs = millis(facts.snoozedUntil);
  if (snoozedUntilMs !== null && snoozedUntilMs > nowMs) return false;
  return autoArchiveActivityMs(facts) < idleBeforeMs;
}
