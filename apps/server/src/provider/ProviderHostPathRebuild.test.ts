import { it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { assert } from "vite-plus/test";

import { HostPathSettled } from "../os-jank.ts";
import * as ProviderHostPathRebuild from "./ProviderHostPathRebuild.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const id = ProviderInstanceId.make;
const provider = (instanceId: string, enabled: boolean, installed: boolean) =>
  ({ instanceId: id(instanceId), enabled, installed }) as unknown as ServerProvider;

const providersFixture = [
  provider("missing", true, false),
  provider("claude-idle", true, true),
  provider("claude-busy", true, true),
  provider("off", false, false),
];

const start = Effect.fn("start")(function* (input: {
  readonly settled: Effect.Effect<boolean>;
  readonly busy: (instanceId: ProviderInstanceId) => boolean;
  readonly signingIn?: (instanceId: ProviderInstanceId) => boolean;
  // What the registry knows about an instance: absent from it, or present without a sign-in.
  readonly lookup?: (instanceId: ProviderInstanceId) => "unlisted" | "no-auth" | undefined;
}) {
  const rebuilt: Array<ReadonlyArray<ProviderInstanceId>> = [];
  const judged: Array<ReadonlyArray<ProviderInstanceId>> = [];
  let judging = false;
  const rebuiltWhileJudging: Array<boolean> = [];
  const signInReadWhileJudging: Array<boolean> = [];
  const scope = yield* Scope.make();
  yield* Layer.build(
    ProviderHostPathRebuild.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providersFixture),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: (instanceId) => {
            const known = input.lookup?.(instanceId);
            if (known === "unlisted") return Effect.undefined;
            if (known === "no-auth") return Effect.succeed({} as unknown as ProviderInstance);
            return Effect.succeed({
              auth: {
                isChangingCredentials: Effect.sync(() => {
                  signInReadWhileJudging.push(judging);
                  return input.signingIn?.(instanceId) ?? false;
                }),
              },
            } as unknown as ProviderInstance);
          },
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
          rebuild: (ids) =>
            Effect.sync(() => {
              rebuilt.push(ids);
              rebuiltWhileJudging.push(judging);
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderHostPathRebuild.ProviderLiveSessions, {
          // The judgement and the rebuild are one step: nothing opens between them.
          withIdleInstances: (instanceIds, use) =>
            Effect.suspend(() => {
              judged.push(instanceIds);
              judging = true;
              return use(instanceIds.filter((instanceId) => !input.busy(instanceId)));
            }).pipe(Effect.ensuring(Effect.sync(() => void (judging = false)))),
        }),
      ),
    ),
  ).pipe(Scope.provide(scope), Effect.provideService(HostPathSettled, input.settled));
  return { rebuilt, judged, rebuiltWhileJudging, signInReadWhileJudging, scope };
});

it.effect("rebuilds idle enabled instances once the launch PATH read grew PATH", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<boolean>();
    const { rebuilt, judged, rebuiltWhileJudging, signInReadWhileJudging, scope } = yield* start({
      settled: Deferred.await(gate),
      busy: (instanceId) => instanceId === id("claude-busy"),
    });

    // The read has not finished: nothing is rebuilt, whoever probes meanwhile.
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, []);
    assert.deepStrictEqual(judged, []);

    yield* Deferred.succeed(gate, true);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    // Missing and idle installed instances; not the disabled one, not the one with a live session.
    assert.deepStrictEqual(rebuilt, [[id("missing"), id("claude-idle")]]);
    // Every enabled instance is put to the live check, and the rebuild runs inside it.
    assert.deepStrictEqual(judged, [[id("missing"), id("claude-idle"), id("claude-busy")]]);
    assert.deepStrictEqual(rebuiltWhileJudging, [true]);
    // Each idle instance is checked for a sign-in inside the same judgement, so none starts
    // between the check and the rebuild.
    assert.deepStrictEqual(signInReadWhileJudging, [true, true]);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("rebuilds nothing when the launch PATH read did not grow PATH", () =>
  Effect.gen(function* () {
    const { rebuilt } = yield* start({ settled: Effect.succeed(false), busy: () => false });
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, []);
  }),
);

it.effect("keeps instances with a live or starting session on their old PATH", () =>
  Effect.gen(function* () {
    const { rebuilt } = yield* start({ settled: Effect.succeed(true), busy: () => true });
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, []);
  }),
);

it.effect("keeps instances with a sign-in in progress on their old PATH", () =>
  Effect.gen(function* () {
    const { rebuilt } = yield* start({
      settled: Effect.succeed(true),
      busy: () => false,
      signingIn: (instanceId) => instanceId === id("claude-idle"),
    });
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, [[id("missing"), id("claude-busy")]]);
  }),
);

it.effect("rebuilds instances that have no sign-in or are not in the registry", () =>
  Effect.gen(function* () {
    const { rebuilt } = yield* start({
      settled: Effect.succeed(true),
      busy: () => false,
      lookup: (instanceId) =>
        instanceId === id("missing")
          ? "unlisted"
          : instanceId === id("claude-idle")
            ? "no-auth"
            : undefined,
    });
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, [[id("missing"), id("claude-idle"), id("claude-busy")]]);
  }),
);
