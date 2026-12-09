import type { DataFreshness } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

/** What one load produced. `error` marks a partial failure: the value is usable but has old parts. */
export interface StaleCacheLoad<A> {
  readonly value: A;
  readonly error?: string;
}

export interface StaleCacheRead<A> {
  readonly value: A;
  readonly freshness: DataFreshness;
}

interface Entry<A> {
  readonly value: A;
  /** When `value` was last read without a failure. */
  readonly at: number;
  /** The last read that failed, kept beside the old value. */
  readonly failure: { readonly at: number; readonly message: string } | null;
}

// A keyed cache that answers an expired key with the old value while one shared read refreshes it.
// A key with no value waits for its first read. A failed read keeps the old value and counts as
// an attempt, so the next one waits `freshMs`. Reads run in the cache's scope: a caller leaving
// does not cancel them, so `load` must end on its own.
export const makeStaleCache = Effect.fn("StaleCache.make")(function* <A, E>(options: {
  readonly freshMs: number;
  readonly capacity: number;
  /** `force` is true when the user asked for this read; sources with their own cache skip it. */
  readonly load: (
    key: string,
    previous: A | undefined,
    context: { readonly force: boolean },
  ) => Effect.Effect<StaleCacheLoad<A>, E>;
  readonly describeError: (error: E) => string;
  readonly onRefreshed?: Effect.Effect<void>;
}) {
  const scope = yield* Effect.scope;
  const entries = new Map<string, Entry<A>>();
  const inflight = new Map<
    string,
    { readonly done: Deferred.Deferred<Entry<A>, E>; readonly forced: boolean }
  >();

  const remember = (key: string, entry: Entry<A>) => {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > options.capacity) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  /** Starts the one read for `key`, or joins the one already running. */
  const refresh = (key: string, background: boolean, forced: boolean) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflight.get(key);
        if (existing !== undefined) return existing.done;
        const done = Deferred.makeUnsafe<Entry<A>, E>();
        inflight.set(key, { done, forced });
        const startedAt = yield* Clock.currentTimeMillis;
        const finish = Effect.fn("StaleCache.finish")(function* (
          exit: Exit.Exit<StaleCacheLoad<A>, E>,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const previous = entries.get(key);
          if (Exit.isSuccess(exit)) {
            const { value, error } = exit.value;
            // A partial failure keeps the old value's age, so the page does not call it all new.
            const kept = error !== undefined && previous !== undefined;
            const entry: Entry<A> = {
              value,
              at: kept ? previous.at : startedAt,
              failure: kept ? { at: now, message: error } : null,
            };
            remember(key, entry);
            inflight.delete(key);
            yield* Deferred.succeed(done, entry);
          } else {
            const failed = Cause.findErrorOption(exit.cause);
            if (previous !== undefined) {
              const message = Option.isSome(failed)
                ? options.describeError(failed.value)
                : "无法读取";
              remember(key, { ...previous, failure: { at: now, message } });
            }
            inflight.delete(key);
            yield* Deferred.failCause(done, exit.cause);
          }
          if (background && options.onRefreshed !== undefined) yield* options.onRefreshed;
        });
        yield* options
          .load(key, entries.get(key)?.value, { force: forced })
          .pipe(Effect.exit, Effect.flatMap(finish), Effect.forkIn(scope));
        return done;
      }),
    );

  const describe = (key: string, entry: Entry<A>): StaleCacheRead<A> => ({
    value: entry.value,
    freshness: {
      updatedAt: entry.at,
      refreshing: inflight.has(key),
      ...(entry.failure === null ? {} : { refreshError: entry.failure.message }),
    },
  });

  const get = Effect.fn("StaleCache.get")(function* (
    key: string,
    mode: {
      readonly allowStale: boolean;
      /** Read again even inside the fresh window. A read already running is joined, not doubled. */
      readonly force?: boolean;
    },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const entry = entries.get(key);
    if (entry === undefined) {
      const loaded = yield* Effect.flatMap(
        refresh(key, false, mode.force === true),
        Deferred.await,
      );
      return describe(key, loaded);
    }
    const lastAttempt = Math.max(entry.at, entry.failure?.at ?? 0);
    if (mode.force !== true && now - lastAttempt < options.freshMs) return describe(key, entry);
    if (mode.allowStale && mode.force !== true) {
      yield* refresh(key, true, false);
      return describe(key, entry);
    }
    // A read that began before the user asked may have been served from a source's own cache, so
    // a forced caller waits for it and then reads once more; callers that all force share that one.
    const running = inflight.get(key);
    if (mode.force === true && running !== undefined && !running.forced) {
      yield* Effect.exit(Deferred.await(running.done));
    }
    const loaded = yield* Effect.flatMap(refresh(key, false, mode.force === true), Deferred.await);
    return describe(key, loaded);
  });

  return { get };
});
