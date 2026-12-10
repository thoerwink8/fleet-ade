import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

export class ProviderInstanceUse extends Context.Service<
  ProviderInstanceUse,
  {
    /**
     * Runs `effect` with the instance counted as in use. The count is taken under the lifecycle
     * lock, so it waits out a running `exclusive`, and `effect` itself runs without the lock.
     */
    readonly track: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs `use` holding the lifecycle lock with the instances in use right now. Nothing new can be
     * counted until `use` is done. Never call `track` from inside `use`.
     */
    readonly exclusive: <A, E, R>(
      use: (inUse: ReadonlySet<ProviderInstanceId>) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstanceUse") {}

// A provider instance rebuild closes the instance scope, which cuts off anything running on it.
// `track` holds the lock only while it registers, never across `effect`.
export const make = Effect.gen(function* () {
  const counts = yield* Ref.make(new Map<ProviderInstanceId, number>());
  const lifecycle = yield* Semaphore.make(1);
  const adjust = (instanceId: ProviderInstanceId, delta: 1 | -1) =>
    Ref.update(counts, (current) => {
      const updated = new Map(current);
      const count = (current.get(instanceId) ?? 0) + delta;
      if (count > 0) updated.set(instanceId, count);
      else updated.delete(instanceId);
      return updated;
    });
  const track = Effect.fn("ProviderInstanceUse.track")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    return yield* Effect.acquireUseRelease(
      lifecycle.withPermits(1)(adjust(instanceId, 1)),
      () => effect,
      () => adjust(instanceId, -1),
    );
  });
  const exclusive = Effect.fn("ProviderInstanceUse.exclusive")(function* <A, E, R>(
    use: (inUse: ReadonlySet<ProviderInstanceId>) => Effect.Effect<A, E, R>,
  ) {
    return yield* lifecycle.withPermits(1)(
      Effect.gen(function* () {
        const inUse = new Set((yield* Ref.get(counts)).keys());
        return yield* use(inUse);
      }),
    );
  });
  return ProviderInstanceUse.of({ track, exclusive });
});

export const layer = Layer.effect(ProviderInstanceUse, make);
