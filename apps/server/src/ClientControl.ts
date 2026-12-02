import {
  WindowControlOperation,
  WindowControlRequest,
  WindowControlResult,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Clock, Context, Schema, Deferred, Effect, Layer, Queue, Stream } from "effect";

export class ControlError extends Schema.TaggedError<ControlError>()("ControlError", {
  reason: Schema.String,
  candidates: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

type Operation = typeof WindowControlOperation.Type;
type Result = typeof WindowControlResult.Type;
type Request = typeof WindowControlRequest.Type;

export function make() {
  const windows = new Map<
    string,
    {
      allowed: boolean;
      queue: Queue.Queue<Request>;
      pending: Map<
        string,
        { kind: Operation["kind"]; reply: Deferred.Deferred<Result, ControlError> }
      >;
    }
  >();
  const cancel = Effect.fn("ClientControl.cancel")(function* (id: string, reason: string) {
    const window = windows.get(id);
    if (!window) return;
    window.allowed = false;
    const pending = Array.from(window.pending.values());
    window.pending.clear();
    for (const { reply } of pending) yield* Deferred.fail(reply, new ControlError({ reason }));
  });
  const register = Effect.fn("ClientControl.register")(function* (id: string, allowed: boolean) {
    const queue = yield* Queue.unbounded<Request>();
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        if (windows.has(id)) return yield* new ControlError({ reason: "already subscribed" });
        windows.set(id, { allowed, queue, pending: new Map() });
      }),
      () =>
        cancel(id, "disconnected").pipe(Effect.tap(() => Effect.sync(() => windows.delete(id)))),
    );
    return queue;
  });
  return {
    register,
    clients: Effect.sync(() => Array.from(windows, ([id, { allowed }]) => ({ id, allowed }))),
    subscribe: (id: string, allowed: boolean) =>
      Stream.unwrap(
        register(id, allowed).pipe(
          Effect.map((queue) =>
            Stream.make("ready" as const).pipe(Stream.concat(Stream.fromQueue(queue))),
          ),
        ),
      ),
    consent: Effect.fn("ClientControl.consent")(function* (id: string, allowed: boolean) {
      const window = windows.get(id);
      if (!window) return yield* new ControlError({ reason: "unknown window" });
      if (allowed) window.allowed = true;
      else yield* cancel(id, "not allowed");
    }),
    respond: Effect.fn("ClientControl.respond")(function* (
      id: string,
      request: string,
      result: Result,
    ) {
      const window = windows.get(id);
      const pending = window?.pending.get(request);
      if (
        !pending ||
        (result.kind === "unavailable" ? pending.kind !== "run" : pending.kind !== result.kind)
      )
        return yield* new ControlError({ reason: "unknown or mismatched request" });
      window?.pending.delete(request);
      if (result.kind === "unavailable") {
        yield* Deferred.fail(pending.reply, new ControlError({ reason: "command unavailable" }));
      } else {
        yield* Deferred.succeed(pending.reply, result);
      }
    }),
    request: Effect.fn("ClientControl.request")(function* (
      caller: string,
      target: string | undefined,
      operation: Operation,
    ) {
      const candidates = Array.from(windows)
        .filter(([, window]) => window.allowed)
        .map(([id]) => id);
      const client = target ?? (candidates.length === 1 ? candidates[0] : undefined);
      return yield* Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + 5000;
        const reply = yield* Deferred.make<Result, ControlError>();
        const window = client === undefined ? undefined : windows.get(client);
        if (!client || !window?.allowed)
          return yield* new ControlError({ reason: "select an allowed window", candidates });
        const id = SecureRandom.uuidV4Unsafe();
        window.pending.set(id, { kind: operation.kind, reply });
        return yield* Queue.offer(window.queue, { id, client, operation, deadline }).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(new ControlError({ reason: "timeout" })),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              window.pending.delete(id);
            }),
          ),
        );
      }).pipe(
        Effect.onExit((exit) =>
          Effect.logInfo("Window control request", {
            caller,
            client,
            command: operation.kind === "run" ? operation.command : operation.kind,
            result: exit._tag,
          }),
        ),
      );
    }),
  };
}

export class ClientControl extends Context.Service<ClientControl, ReturnType<typeof make>>()(
  "t3/ClientControl",
) {}
export const layer = Layer.sync(ClientControl, make);
