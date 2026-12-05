import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ThreadId, type ServerSettings } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import * as ServerSettings_ from "../serverSettings.ts";
import { AUTO_ARCHIVE_DAY_MS } from "./AutoArchive.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadAutoArchiveService from "./ThreadAutoArchiveService.ts";

const NOW_MS = Date.parse("2026-09-04T12:00:00.000Z");
const THREAD_COUNT = 120;
const thread = (index: number) => ThreadId.make(`thread:${String(index).padStart(3, "0")}`);

type AutoArchiveCommand = Extract<
  Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0],
  { readonly type: "thread.auto-archive" }
>;

const stale = (
  threadId: ThreadId,
  ageDays: number,
): ProjectionStore.ProjectionAutoArchiveFacts => ({
  threadId,
  createdAt: DateTime.makeUnsafe(NOW_MS - ageDays * AUTO_ARCHIVE_DAY_MS),
  unarchivedAt: null,
  pinnedAt: null,
  snoozedUntil: null,
  lastSnoozeWakeAt: null,
  latestUserMessageAt: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  hasLiveRun: false,
  hasActiveDelegatedTask: false,
  hasPendingRuntimeRequest: false,
});

const makeHarness = Effect.fn(function* (input: {
  readonly autoArchiveAfterDays: unknown;
  readonly facts: ReadonlyArray<ProjectionStore.ProjectionAutoArchiveFacts>;
  readonly refuse?: ThreadId;
}) {
  yield* TestClock.setTime(NOW_MS);
  const settings = yield* Ref.make({
    ...DEFAULT_SERVER_SETTINGS,
    autoArchiveAfterDays: input.autoArchiveAfterDays,
  } as unknown as ServerSettings);
  const facts = yield* Ref.make(input.facts);
  const factReads = yield* Ref.make(0);
  const commands = yield* Ref.make<ReadonlyArray<AutoArchiveCommand>>([]);
  const dispatched = yield* Queue.unbounded<AutoArchiveCommand>();
  const settingsRead = yield* Queue.unbounded<void>();
  const layer = Layer.mergeAll(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getAutoArchiveFacts: () =>
        Ref.update(factReads, (count) => count + 1).pipe(Effect.andThen(Ref.get(facts))),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      dispatch: (command) => {
        if (command.type !== "thread.auto-archive") {
          return Effect.die(new Error(`Unexpected command: ${command.type}`));
        }
        return Effect.gen(function* () {
          yield* Ref.update(commands, (recorded) => [...recorded, command]);
          yield* Queue.offer(dispatched, command);
          if (command.threadId === input.refuse) {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "refused",
            });
          }
          // The archive takes the thread out of the unarchived list the scan reads.
          yield* Ref.update(facts, (rows) =>
            rows.filter((row) => row.threadId !== command.threadId),
          );
          return { sequence: 1, storedEvents: [{} as never] };
        });
      },
    }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(1)),
    ),
    Layer.mock(ServerSettings_.ServerSettingsService)({
      getSettings: Queue.offer(settingsRead, undefined).pipe(Effect.andThen(Ref.get(settings))),
    }),
  );
  const service = yield* ThreadAutoArchiveService.make.pipe(Effect.provide(layer));
  return {
    service,
    commands,
    dispatched,
    settingsRead,
    factReads,
    setDays: (days: unknown) =>
      Ref.update(
        settings,
        (current) => ({ ...current, autoArchiveAfterDays: days }) as unknown as ServerSettings,
      ),
  };
});

const staleThreads = Array.from({ length: THREAD_COUNT }, (_, index) =>
  // Older threads have lower indexes, so "oldest first" is "lowest index first".
  stale(thread(index), 100 - index / 2),
);

describe("ThreadAutoArchiveService", () => {
  it.effect(
    "does nothing while the setting is off or holds a bad value, and does not read threads",
    () =>
      Effect.gen(function* () {
        for (const days of [null, undefined, 0, -3, 2.5, 366, "14", Number.NaN]) {
          const harness = yield* makeHarness({ autoArchiveAfterDays: days, facts: staleThreads });
          assert.equal(yield* harness.service.sweep(), 0, String(days));
          assert.deepEqual(yield* Ref.get(harness.commands), [], String(days));
          assert.equal(yield* Ref.get(harness.factReads), 0, String(days));
        }
      }),
  );

  it.effect("archives the oldest threads first, a batch at a time, until the backlog is gone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ autoArchiveAfterDays: 14, facts: staleThreads });
      const batch = ThreadAutoArchiveService.AUTO_ARCHIVE_BATCH_SIZE;
      assert.isAbove(THREAD_COUNT, batch * 2);
      const archivedPerSweep = [
        yield* harness.service.sweep(),
        yield* harness.service.sweep(),
        yield* harness.service.sweep(),
        yield* harness.service.sweep(),
      ];
      assert.deepEqual(archivedPerSweep, [batch, batch, THREAD_COUNT - batch * 2, 0]);
      const order = (yield* Ref.get(harness.commands)).map((command) => command.threadId);
      assert.deepEqual(
        order,
        Array.from({ length: THREAD_COUNT }, (_, index) => thread(index)),
      );
      // Each command carries the threshold the scan used: now minus the setting.
      for (const command of yield* Ref.get(harness.commands)) {
        assert.equal(DateTime.toEpochMillis(command.idleBefore), NOW_MS - 14 * AUTO_ARCHIVE_DAY_MS);
      }
      assert.equal(
        new Set((yield* Ref.get(harness.commands)).map((c) => c.commandId)).size,
        THREAD_COUNT,
      );
    }),
  );

  it.effect(
    "leaves threads that are not idle long enough, and counts a refused thread as skipped",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          autoArchiveAfterDays: 14,
          refuse: thread(1),
          facts: [
            stale(thread(0), 30),
            stale(thread(1), 30),
            stale(thread(2), 14),
            stale(thread(3), 13),
          ],
        });
        // thread 2 is exactly 14 days idle, which is not before the threshold.
        assert.equal(yield* harness.service.sweep(), 1);
        assert.deepEqual(
          (yield* Ref.get(harness.commands)).map((command) => command.threadId),
          [thread(0), thread(1)],
        );
        // The refused thread stays for the next sweep.
        assert.equal(yield* harness.service.sweep(), 0);
        assert.deepEqual(
          (yield* Ref.get(harness.commands)).map((command) => command.threadId),
          [thread(0), thread(1), thread(1)],
        );
      }),
  );

  it.effect("does not dispatch for a parent with an active delegated child", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        autoArchiveAfterDays: 14,
        facts: [{ ...stale(thread(0), 30), hasActiveDelegatedTask: true }],
      });
      assert.equal(yield* harness.service.sweep(), 0);
      assert.deepEqual(yield* Ref.get(harness.commands), []);
    }),
  );

  it.effect("sweeps on a timer and reads the setting each time, so a change needs no restart", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        autoArchiveAfterDays: null,
        facts: [stale(thread(0), 30)],
      });
      yield* harness.service.start();
      // The first sweep runs at start; the setting is off, so it reads no threads.
      yield* Queue.take(harness.settingsRead);
      assert.equal(yield* Ref.get(harness.factReads), 0);
      yield* TestClock.adjust(ThreadAutoArchiveService.AUTO_ARCHIVE_SWEEP_INTERVAL);
      yield* Queue.take(harness.settingsRead);
      assert.deepEqual(yield* Ref.get(harness.commands), []);

      yield* harness.setDays(14);
      yield* TestClock.adjust(ThreadAutoArchiveService.AUTO_ARCHIVE_SWEEP_INTERVAL);
      assert.equal((yield* Queue.take(harness.dispatched)).threadId, thread(0));
      assert.lengthOf(yield* Ref.get(harness.commands), 1);

      yield* harness.setDays(null);
      yield* Ref.set(harness.commands, []);
      yield* TestClock.adjust(ThreadAutoArchiveService.AUTO_ARCHIVE_SWEEP_INTERVAL);
      yield* Queue.take(harness.settingsRead);
      assert.deepEqual(yield* Ref.get(harness.commands), []);
    }),
  );
});
