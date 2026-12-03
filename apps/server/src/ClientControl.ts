import {
  AuthEnvironmentScope,
  uiControlScopes,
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

export class ControlScopeError extends Schema.TaggedError<ControlScopeError>()(
  "ControlScopeError",
  { scope: AuthEnvironmentScope },
) {}

type Operation = typeof WindowControlOperation.Type;
type Result = typeof WindowControlResult.Type;
type Request = typeof WindowControlRequest.Type;

export function make() {
  const windows = new Map<
    string,
    {
      allowed: boolean;
      canCapture: boolean | undefined;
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
  const register = Effect.fn("ClientControl.register")(function* (
    id: string,
    allowed: boolean,
    canCapture?: boolean,
  ) {
    const queue = yield* Queue.unbounded<Request>();
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        if (windows.has(id)) return yield* new ControlError({ reason: "already subscribed" });
        windows.set(id, { allowed, canCapture, queue, pending: new Map() });
      }),
      () =>
        cancel(id, "disconnected").pipe(Effect.tap(() => Effect.sync(() => windows.delete(id)))),
    );
    return queue;
  });
  const clients = Effect.sync(() =>
    Array.from(windows, ([id, { allowed, canCapture }]) => ({
      id,
      allowed,
      canCapture: canCapture === true,
    })),
  );
  const service = {
    register,
    clients,
    subscribe: (id: string, allowed: boolean, canCapture?: boolean) =>
      Stream.unwrap(
        register(id, allowed, canCapture).pipe(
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
        (result.kind === "unavailable"
          ? pending.kind !== "run"
          : result.kind === "unsupported"
            ? pending.kind !== "screenshot"
            : pending.kind !== result.kind)
      )
        return yield* new ControlError({ reason: "unknown or mismatched request" });
      window?.pending.delete(request);
      if (result.kind === "unsupported") {
        yield* Deferred.fail(pending.reply, new ControlError({ reason: "unsupported" }));
      } else if (result.kind === "unavailable") {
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
        // Older renderers cannot decode a screenshot operation on their existing subscription.
        if (operation.kind === "screenshot" && window.canCapture === undefined)
          return yield* new ControlError({ reason: "unsupported" });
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
            ...(operation.kind === "screenshot"
              ? {}
              : { command: operation.kind === "run" ? operation.command : operation.kind }),
            result: exit._tag,
            ...(operation.kind === "screenshot"
              ? {
                  bytes:
                    exit._tag === "Success" && exit.value.kind === "screenshot"
                      ? Buffer.byteLength(exit.value.png, "base64")
                      : 0,
                }
              : {}),
          }),
        ),
      );
    }),
  };
  return {
    ...service,
    /** The one entry for outside callers: checks the caller's grant for the operation, then runs it. */
    control: Effect.fn("ClientControl.control")(function* (
      caller: { readonly id: string; readonly scopes: ReadonlyArray<AuthEnvironmentScope> },
      input: {
        readonly client?: string | undefined;
        readonly operation: Operation | { readonly kind: "clients" };
      },
    ) {
      const { operation } = input;
      const scope = uiControlScopes[operation.kind];
      if (!caller.scopes.includes(scope)) {
        yield* Effect.logInfo("Window control request", {
          caller: caller.id,
          client: input.client,
          ...(operation.kind === "screenshot"
            ? { bytes: 0 }
            : { command: operation.kind === "run" ? operation.command : operation.kind }),
          result: "insufficient_scope",
        });
        return yield* new ControlScopeError({ scope });
      }
      if (operation.kind === "clients") {
        yield* Effect.logInfo("Window control request", {
          caller: caller.id,
          command: "clients",
          result: "Success",
        });
        return { kind: "clients" as const, clients: yield* clients };
      }
      return yield* service.request(caller.id, input.client, operation);
    }),
  };
}

export type ClientControlShape = ReturnType<typeof make>;
export class ClientControl extends Context.Service<ClientControl, ClientControlShape>()(
  "t3/ClientControl",
) {}
export const layer = Layer.sync(ClientControl, make);
