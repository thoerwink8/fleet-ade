import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { isLinuxTrayAvailable } from "./LinuxTray.ts";

describe("isLinuxTrayAvailable", () => {
  it.effect("is available when a StatusNotifier host is registered", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* isLinuxTrayAvailable(() => Promise.resolve(true)));
    }),
  );

  it.effect("is unavailable when no host is registered", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* isLinuxTrayAvailable(() => Promise.resolve(false)));
    }),
  );

  it.effect("is unavailable when the session bus or watcher cannot be reached", () =>
    Effect.gen(function* () {
      assert.isFalse(
        yield* isLinuxTrayAvailable(() => Promise.reject(new Error("no session bus"))),
      );
    }),
  );

  it.effect("is unavailable when the bus does not answer in time", () =>
    Effect.gen(function* () {
      const probe = yield* isLinuxTrayAvailable(
        () => new Promise<boolean>(() => undefined),
        "2 seconds",
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("1999 millis");
      assert.isUndefined(probe.pollUnsafe(), "the probe must still be waiting before the timeout");
      yield* TestClock.adjust("1 millis");
      assert.isFalse(yield* Fiber.join(probe));
    }),
  );
});
