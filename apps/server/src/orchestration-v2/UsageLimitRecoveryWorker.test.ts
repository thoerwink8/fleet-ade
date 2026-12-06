import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

describe("sweep auto-resume by billing", () => {
  const sweepNow = Date.parse("2026-07-01T09:00:00.000Z");
  const instance = (id: string) => ProviderInstanceId.make(id);
  const provider = (
    id: string,
    driver: string,
    auth: ServerProvider["auth"],
    checkedAtMs = sweepNow,
  ) =>
    ({
      instanceId: instance(id),
      driver: ProviderDriverKind.make(driver),
      auth,
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
    }) as ServerProvider;
  const candidate = (id: string, providerInstanceId: ProviderInstanceId) => {
    const failedAt = DateTime.makeUnsafe(sweepNow - HOUR_MS);
    return {
      id: ThreadId.make(id),
      providerInstanceId,
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(sweepNow + HOUR_MS)),
      latestRunId: RunId.make(`run:${id}`),
      latestRunCompletedAt: failedAt,
      updatedAt: failedAt,
      archivedAt: null,
      settledOverride: null,
      pendingRuntimeRequest: null,
      limitRecovery: null,
      snoozedUntil: null,
    } satisfies ProjectionStore.ProjectionLimitRecoveryCandidate;
  };

  // Returns the thread ids the worker armed for auto-resume in its first sweep.
  const armedBy = (
    settings: Record<string, unknown>,
    providers: ReadonlyArray<ServerProvider>,
    candidates: ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>,
    refreshed: Effect.Effect<ReadonlyArray<ServerProvider>> = Effect.succeed(providers),
    extraScans = 0,
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(sweepNow);
      const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const armed: Array<string> = [];
      const probed: Array<string> = [];
      let askedAutoResume: boolean | undefined;
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: (options) => {
                askedAutoResume = options.autoResume;
                return Effect.succeed(candidates);
              },
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (input) =>
                Effect.sync(() => {
                  if (input.limitRecovery.autoResume) armed.push(input.threadId);
                }),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({ snoozeLimitedThreads: false, ...settings } as never),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              refreshInstance: (instanceId) =>
                Effect.sync(() => probed.push(instanceId)).pipe(Effect.andThen(refreshed)),
              streamChanges: Stream.fromQueue(changes),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        // A provider change wakes an idle worker for another scan.
        for (let scan = 0; scan < extraScans; scan++) {
          yield* Queue.offer(changes, providers);
          yield* TestClock.adjust("5 seconds");
        }
      }).pipe(Effect.provide(layer));
      // The mock never records the arm, so later ticks arm the same threads again.
      return {
        armed: [...new Set(armed)],
        askedAutoResume,
        probed: [...new Set(probed)],
        probeCount: probed.length,
      };
    });

  const providers = [
    provider("codex_login", "codex", { status: "authenticated", type: "chatgpt" }),
    provider("codex_key", "codex", { status: "authenticated", type: "apiKey" }),
  ];
  const threads = [
    candidate("thread:key", instance("codex_key")),
    candidate("thread:login", instance("codex_login")),
  ];

  it.effect("billing arms the subscription login and leaves the API key alone", () =>
    Effect.gen(function* () {
      const result = yield* armedBy({}, providers, threads);
      assert.deepEqual(result.armed, ["thread:login"]);
    }),
  );

  it.effect("billing re-probes a login checked before the failure and trusts the new answer", () =>
    Effect.gen(function* () {
      const staleSubscription = [
        provider(
          "codex_key",
          "codex",
          { status: "authenticated", type: "chatgpt" },
          sweepNow - 2 * HOUR_MS,
        ),
      ];
      const nowApiKey = [
        provider("codex_key", "codex", { status: "authenticated", type: "apiKey" }),
      ];
      const switched = yield* armedBy(
        {},
        staleSubscription,
        [candidate("thread:key", instance("codex_key"))],
        Effect.succeed(nowApiKey),
      );
      assert.deepEqual(switched.probed, ["codex_key"]);
      assert.deepEqual(switched.armed, []);
      // The registry hands back its cached list when the probe fails or the instance was replaced.
      const probeReturnedStale = yield* armedBy(
        {},
        staleSubscription,
        [candidate("thread:key", instance("codex_key"))],
        Effect.succeed(staleSubscription),
      );
      assert.deepEqual(probeReturnedStale.probed, ["codex_key"]);
      assert.deepEqual(probeReturnedStale.armed, []);
      const probeCrashed = yield* armedBy(
        {},
        staleSubscription,
        [candidate("thread:key", instance("codex_key"))],
        Effect.die("probe crashed"),
      );
      assert.deepEqual(probeCrashed.armed, []);
      const fresh = yield* armedBy({}, providers, threads);
      assert.deepEqual(fresh.probed, []);
    }),
  );

  it.effect("a failing probe is tried once per instance, not per candidate or per scan", () =>
    Effect.gen(function* () {
      const staleSubscription = [
        provider(
          "codex_key",
          "codex",
          { status: "authenticated", type: "chatgpt" },
          sweepNow - 2 * HOUR_MS,
        ),
      ];
      const result = yield* armedBy(
        {},
        staleSubscription,
        [
          candidate("thread:one", instance("codex_key")),
          candidate("thread:two", instance("codex_key")),
        ],
        Effect.succeed(staleSubscription),
        1,
      );
      assert.equal(result.probeCount, 1);
      assert.deepEqual(result.armed, []);
    }),
  );

  it.effect(
    "a login checked exactly at the failure, or a thread already armed, is not probed",
    () =>
      Effect.gen(function* () {
        const exact = yield* armedBy(
          {},
          [
            provider(
              "codex_key",
              "codex",
              { status: "authenticated", type: "chatgpt" },
              sweepNow - HOUR_MS,
            ),
          ],
          [candidate("thread:key", instance("codex_key"))],
        );
        assert.deepEqual(exact.probed, []);
        assert.deepEqual(exact.armed, ["thread:key"]);

        const base = candidate("thread:key", instance("codex_key"));
        const armedAlready = yield* armedBy(
          {},
          [
            provider(
              "codex_key",
              "codex",
              { status: "authenticated", type: "chatgpt" },
              sweepNow - 2 * HOUR_MS,
            ),
          ],
          [
            {
              ...base,
              limitRecovery: {
                runId: base.latestRunId,
                resetAt: base.usageLimitResetAt,
                autoResume: true,
              },
            },
          ],
        );
        assert.deepEqual(armedAlready.probed, []);
      }),
  );

  it.effect("a thread whose provider is gone or has no billing type is not armed", () =>
    Effect.gen(function* () {
      const result = yield* armedBy(
        {},
        [provider("acp", "acpRegistry", { status: "unknown" })],
        [
          candidate("thread:acp", instance("acp")),
          candidate("thread:missing", instance("removed")),
        ],
      );
      assert.deepEqual(result.armed, []);
    }),
  );

  it.effect("always arms both logins, never arms neither", () =>
    Effect.gen(function* () {
      const always = yield* armedBy({ autoResumeLimitedThreadsMode: "always" }, providers, threads);
      assert.sameMembers(always.armed, ["thread:key", "thread:login"]);
      const never = yield* armedBy({ autoResumeLimitedThreadsMode: "never" }, providers, threads);
      assert.deepEqual(never.armed, []);
      assert.equal(never.askedAutoResume, false);
    }),
  );

  it.effect("a stored legacy true or false keeps its meaning", () =>
    Effect.gen(function* () {
      const on = yield* armedBy({ autoResumeLimitedThreads: true }, providers, threads);
      assert.sameMembers(on.armed, ["thread:key", "thread:login"]);
      const off = yield* armedBy({ autoResumeLimitedThreads: false }, providers, threads);
      assert.deepEqual(off.armed, []);
    }),
  );
});
