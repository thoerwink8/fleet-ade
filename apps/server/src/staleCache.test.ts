import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeStaleCache, type StaleCacheLoad } from "./staleCache.ts";

const FRESH_MS = 1_000;

// Each load waits on its own gate, so a test decides when a read finishes without sleeping.
const gatedCache = Effect.fn("gatedCache")(function* () {
  const gates: Array<Deferred.Deferred<StaleCacheLoad<string>, string>> = [];
  const pushes: number[] = [];
  const cache = yield* makeStaleCache<string, string>({
    freshMs: FRESH_MS,
    capacity: 2,
    describeError: (error) => error,
    onRefreshed: Effect.sync(() => {
      pushes.push(pushes.length);
    }),
    load: () => {
      const gate = Deferred.makeUnsafe<StaleCacheLoad<string>, string>();
      gates.push(gate);
      return Deferred.await(gate);
    },
  });
  const settleNext = (value: StaleCacheLoad<string>) => Deferred.succeed(gates.at(-1)!, value);
  return { cache, gates, pushes, settleNext };
});

it.effect("waits for the first read, then serves it until it expires", () =>
  Effect.gen(function* () {
    const { cache, gates, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    assert.strictEqual(gates.length, 1);
    yield* settleNext({ value: "one" });
    const read = yield* Fiber.join(first);
    assert.deepStrictEqual(read, {
      value: "one",
      freshness: { updatedAt: 0, refreshing: false },
    });
    yield* TestClock.adjust(FRESH_MS - 1);
    assert.strictEqual((yield* cache.get("a", { allowStale: true })).value, "one");
    assert.strictEqual(gates.length, 1);
  }),
);

it.effect("returns the old value at once when expired and pushes the new one when it lands", () =>
  Effect.gen(function* () {
    const { cache, gates, pushes, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    yield* settleNext({ value: "old" });
    yield* Fiber.join(first);

    yield* TestClock.adjust(FRESH_MS + 1);
    const stale = yield* cache.get("a", { allowStale: true });
    assert.deepStrictEqual(stale, {
      value: "old",
      freshness: { updatedAt: 0, refreshing: true },
    });
    assert.strictEqual(gates.length, 2);
    assert.deepStrictEqual(pushes, []);

    yield* settleNext({ value: "new" });
    yield* TestClock.adjust(0);
    assert.deepStrictEqual(pushes, [0]);
    const fresh = yield* cache.get("a", { allowStale: true });
    assert.deepStrictEqual(fresh, {
      value: "new",
      freshness: { updatedAt: FRESH_MS + 1, refreshing: false },
    });
  }),
);

it.effect("keeps the old value and says why when the refresh fails", () =>
  Effect.gen(function* () {
    const { cache, gates, pushes, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    yield* settleNext({ value: "old" });
    yield* Fiber.join(first);

    yield* TestClock.adjust(FRESH_MS + 1);
    yield* cache.get("a", { allowStale: true });
    yield* Deferred.fail(gates.at(-1)!, "gh is down");
    yield* TestClock.adjust(0);
    assert.deepStrictEqual(pushes, [0]);

    const kept = yield* cache.get("a", { allowStale: true });
    assert.deepStrictEqual(kept, {
      value: "old",
      freshness: { updatedAt: 0, refreshing: false, refreshError: "gh is down" },
    });
    // The failed attempt counts: the next read waits one window instead of retrying at once.
    assert.strictEqual(gates.length, 2);
    yield* TestClock.adjust(FRESH_MS + 1);
    yield* cache.get("a", { allowStale: true });
    assert.strictEqual(gates.length, 3);
  }),
);

it.effect("runs one read however many callers ask", () =>
  Effect.gen(function* () {
    const { cache, gates, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    yield* settleNext({ value: "old" });
    yield* Fiber.join(first);

    yield* TestClock.adjust(FRESH_MS + 1);
    // The first stale caller starts the read; the rest ask while it is still running.
    const stale = yield* cache.get("a", { allowStale: true });
    assert.strictEqual(gates.length, 2);
    const readers = [
      yield* Effect.forkChild(cache.get("a", { allowStale: true })),
      yield* Effect.forkChild(cache.get("a", { allowStale: false })),
      yield* Effect.forkChild(cache.get("a", { allowStale: false })),
    ];
    yield* Effect.yieldNow;
    assert.strictEqual(gates.length, 2);
    yield* settleNext({ value: "new" });
    assert.strictEqual(stale.value, "old");
    const reads = yield* Effect.forEach(readers, Fiber.join);
    assert.deepStrictEqual(
      reads.map((read) => read.value),
      ["old", "new", "new"],
    );
    assert.strictEqual(gates.length, 2);
  }),
);

it.effect("keeps the old age when a refresh brings only part of the answer", () =>
  Effect.gen(function* () {
    const { cache, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    yield* settleNext({ value: "old" });
    yield* Fiber.join(first);

    yield* TestClock.adjust(FRESH_MS + 1);
    yield* cache.get("a", { allowStale: true });
    yield* settleNext({ value: "mixed", error: "one part failed" });
    yield* TestClock.adjust(0);
    const read = yield* cache.get("a", { allowStale: true });
    assert.deepStrictEqual(read, {
      value: "mixed",
      freshness: { updatedAt: 0, refreshing: false, refreshError: "one part failed" },
    });
  }),
);

it.effect("fails a caller that waits when the first read fails", () =>
  Effect.gen(function* () {
    const { cache, gates } = yield* gatedCache();
    const first = yield* Effect.forkChild(Effect.flip(cache.get("a", { allowStale: true })));
    yield* TestClock.adjust(0);
    yield* Deferred.fail(gates.at(-1)!, "no host");
    assert.strictEqual(yield* Fiber.join(first), "no host");
  }),
);

it.effect("reads again inside the fresh window when forced, joining a read already running", () =>
  Effect.gen(function* () {
    const { cache, gates, settleNext } = yield* gatedCache();
    const first = yield* Effect.forkChild(cache.get("a", { allowStale: true }));
    yield* TestClock.adjust(0);
    yield* settleNext({ value: "one" });
    yield* Fiber.join(first);

    yield* TestClock.adjust(FRESH_MS / 2);
    assert.strictEqual((yield* cache.get("a", { allowStale: true })).value, "one");
    assert.strictEqual(gates.length, 1);

    const forced = yield* Effect.forkChild(cache.get("a", { allowStale: false, force: true }));
    yield* Effect.yieldNow;
    const joined = yield* Effect.forkChild(cache.get("a", { allowStale: false, force: true }));
    yield* Effect.yieldNow;
    assert.strictEqual(gates.length, 2);
    yield* settleNext({ value: "two" });
    assert.strictEqual((yield* Fiber.join(forced)).value, "two");
    assert.strictEqual((yield* Fiber.join(joined)).value, "two");
    assert.strictEqual(gates.length, 2);
  }),
);
