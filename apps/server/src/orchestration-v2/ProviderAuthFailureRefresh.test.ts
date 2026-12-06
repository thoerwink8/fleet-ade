import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAuthFailureRefresh from "./ProviderAuthFailureRefresh.ts";

const failureAt = Date.parse("2026-07-01T09:00:00.000Z");
const instanceId = ProviderInstanceId.make("claude");

const errorItem = (failureClass: string, status: string) =>
  ({
    type: "turn-item.updated",
    payload: {
      type: "error",
      threadId: ThreadId.make("thread:signed-out"),
      status,
      updatedAt: DateTime.makeUnsafe(failureAt),
      failure: { class: failureClass },
    },
  }) as unknown as OrchestrationV2DomainEvent;

const cachedAt = (checkedAtMs: number) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
    auth: { status: "authenticated", type: "pro" },
  }) as ServerProvider;

const probesAfter = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(failureAt);
    const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const probed = yield* Deferred.make<void>();
    const probes: Array<string> = [];
    const layer = ProviderAuthFailureRefresh.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.fromQueue(queue) }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed({ providerInstanceId: instanceId } as never),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([cachedAt(failureAt - 60_000)]),
            refreshInstance: (id) =>
              Effect.sync(() => probes.push(id)).pipe(
                Effect.andThen(Deferred.succeed(probed, undefined)),
                Effect.as([]),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      for (const event of events) yield* Queue.offer(queue, event);
      // A final marker event proves every earlier event was handled.
      yield* Queue.offer(queue, errorItem("auth_error", "failed"));
      yield* Deferred.await(probed);
    }).pipe(Effect.provide(layer));
    return probes;
  });

it.effect("an authentication failure re-probes the instance whose status predates it", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* probesAfter([]), ["claude"]);
  }),
);

it.effect("other failures and a retry still running do not probe", () =>
  Effect.gen(function* () {
    // Only the closing marker probes; the two events before it are skipped.
    const probes = yield* probesAfter([
      errorItem("provider_error", "failed"),
      errorItem("auth_error", "running"),
    ]);
    assert.deepEqual(probes, ["claude"]);
  }),
);
