import { CommandId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AUTO_ARCHIVE_DAY_MS,
  autoArchiveActivityMs,
  isAutoArchiveEligible,
  resolveAutoArchiveAfterDays,
} from "./AutoArchive.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Archiving is measured in days, so a slow cadence loses nothing and keeps the scan off the hot path. */
export const AUTO_ARCHIVE_SWEEP_INTERVAL = Duration.minutes(15);
/** A backlog drains over several sweeps instead of one burst of commands and client updates. */
export const AUTO_ARCHIVE_BATCH_SIZE = 50;

/**
 * Archives threads that have sat idle for `autoArchiveAfterDays`, oldest first, through
 * `thread.auto-archive`, which archives like `thread.archive` after rechecking the thread.
 * The setting is read at each sweep, so a change applies without a restart.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  /** Returns how many threads were archived. */
  const sweep = Effect.fn("ThreadAutoArchiveService.sweep")(function* () {
    const days = resolveAutoArchiveAfterDays((yield* settings.getSettings).autoArchiveAfterDays);
    if (days === null) return 0;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const idleBeforeMs = nowMs - days * AUTO_ARCHIVE_DAY_MS;
    const eligible = (yield* projections.getAutoArchiveFacts())
      .filter((facts) => isAutoArchiveEligible(facts, nowMs, idleBeforeMs))
      .map((facts) => ({ threadId: facts.threadId, activityMs: autoArchiveActivityMs(facts) }))
      .toSorted(
        (left, right) =>
          left.activityMs - right.activityMs || left.threadId.localeCompare(right.threadId),
      );
    let archived = 0;
    for (const { threadId } of eligible.slice(0, AUTO_ARCHIVE_BATCH_SIZE)) {
      const uuid = yield* random.uuidV4();
      const result = yield* orchestrator
        .dispatch({
          type: "thread.auto-archive",
          commandId: CommandId.make(`server:auto-archive:${threadId}:${uuid}`),
          threadId,
          idleBefore: DateTime.makeUnsafe(idleBeforeMs),
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              // A refusal, such as running delegated tasks, leaves the thread for a later sweep.
              Effect.logWarning("automatic thread archive skipped", {
                threadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(null)),
          ),
        );
      if (result !== null && result.storedEvents.length > 0) archived += 1;
    }
    if (archived > 0) {
      yield* Effect.logInfo("archived idle threads", {
        archived,
        afterDays: days,
        remaining: Math.max(0, eligible.length - AUTO_ARCHIVE_BATCH_SIZE),
      });
    }
    return archived;
  });

  const start = Effect.fn("ThreadAutoArchiveService.start")(function* () {
    yield* forkParked(
      sweep().pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("automatic thread archive sweep failed", {
              cause: Cause.pretty(cause),
            }),
        ),
        Effect.repeat(Schedule.spaced(AUTO_ARCHIVE_SWEEP_INTERVAL)),
        Effect.asVoid,
      ),
    );
  });

  return { start, sweep };
});
