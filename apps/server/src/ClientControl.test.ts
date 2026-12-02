import { expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Queue, Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { make } from "./ClientControl.ts";

it.effect("routes only to one allowed window and accepts only its reply", () =>
  Effect.gen(function* () {
    const service = make();
    const run = (id?: string) =>
      service.request("cli", id, { kind: "run", command: "sidebar.toggle" });
    const denied = Effect.fn(function* (id?: string) {
      const fiber = yield* Effect.forkChild(Effect.flip(run(id)), { startImmediately: true });
      yield* TestClock.adjust("5 seconds");
      return yield* Fiber.join(fiber);
    });
    expect((yield* denied()).candidates).toEqual([]);
    const first = yield* service.register("first", false);
    expect(yield* service.clients).toEqual([{ id: "first", allowed: false, canCapture: false }]);
    expect((yield* denied("first")).reason).toBe("select an allowed window");
    yield* service.consent("first", true);
    const unsupported = yield* Effect.flip(service.request("cli", "first", { kind: "screenshot" }));
    expect(unsupported.reason).toBe("unsupported");
    const desktop = yield* service.register("other", true, true);
    expect(yield* service.clients).toContainEqual({ id: "other", allowed: true, canCapture: true });
    const capture = yield* Effect.forkChild(
      service.request("cli", "other", { kind: "screenshot" }),
    );
    const screenshot = yield* Queue.take(desktop);
    const result = { kind: "screenshot" as const, png: "iVBORw0KGgo=" };
    yield* service.respond("other", screenshot.id, result);
    expect(yield* Fiber.join(capture)).toEqual(result);
    expect((yield* denied()).candidates).toEqual(["first", "other"]);
    const fiber = yield* Effect.forkChild(run("first"));
    const request = yield* Queue.take(first);
    expect(
      yield* Effect.result(service.respond("other", request.id, { kind: "run" })),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "unknown or mismatched request" },
    });
    yield* service.respond("first", request.id, { kind: "run" });
    expect(yield* Fiber.join(fiber)).toEqual({ kind: "run" });
  }),
);

it.effect("fails pending requests on deadline, revocation and disconnect", () =>
  Effect.gen(function* () {
    const service = make();
    const scope = yield* Scope.make();
    const queue = yield* service
      .register("first", true)
      .pipe(Effect.provideService(Scope.Scope, scope));
    const request = service.request("cli", undefined, { kind: "state" }).pipe(Effect.flip);
    const expired = yield* Effect.forkChild(request);
    yield* Queue.take(queue);
    yield* TestClock.adjust("5 seconds");
    expect(expired.pollUnsafe()).toBeDefined();
    expect((yield* Fiber.join(expired)).reason).toBe("timeout");
    const revoked = yield* Effect.forkChild(request);
    yield* Queue.take(queue);
    yield* service.consent("first", false);
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.join(revoked)).reason).toBe("not allowed");
    yield* service.consent("first", true);
    const disconnected = yield* Effect.forkChild(request);
    yield* Queue.take(queue);
    yield* Scope.close(scope, Exit.void);
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.join(disconnected)).reason).toBe("disconnected");
    expect(yield* service.clients).toEqual([]);
  }),
);
