import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  type NetworkStatus,
  type PreparedConnection,
  PrimaryConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { createRootRoute, createRouter } from "@tanstack/react-router";
import { Deferred, Effect, Layer, Option, Queue, Stream, SubscriptionRef } from "effect";
import { Atom } from "effect/reactivity";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const { getRuntime, dispatchMenuAction, hasMenuAction } = vi.hoisted(() => ({
  getRuntime: vi.fn(),
  dispatchMenuAction: vi.fn(),
  hasMenuAction: vi.fn(() => true),
}));
vi.mock("../connection/runtime", () => ({
  get connectionAtomRuntime() {
    return getRuntime();
  },
}));
vi.mock("../shortcuts/dispatcher", () => ({ dispatchMenuAction, hasMenuAction }));

import { windowControlConsent } from "../shortcuts/windowControlConsent";
import { watchWindowControl } from "./windowControl";

it.effect.each([true, false])(
  "advertises canCapture=%s on the window control subscription",
  (desktop) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("window-control");
      const reported = yield* Deferred.make<boolean | undefined>();
      const session = {
        client: {
          [WS_METHODS.windowControlSubscribe]: (input: { canCapture?: boolean }) => {
            Deferred.doneUnsafe(reported, Effect.succeed(input.canCapture));
            return Stream.empty;
          },
        },
      } as unknown as RpcSession;
      const supervisor = Layer.mock(EnvironmentSupervisor.EnvironmentSupervisor)({
        session: yield* SubscriptionRef.make(Option.some(session)),
        target: new PrimaryConnectionTarget({
          environmentId,
          label: "window",
          httpBaseUrl: "http://localhost",
          wsBaseUrl: "ws://localhost",
        }),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      });
      const registry = Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
        entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map(),
        ),
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        followStream: (_id, stream) => Stream.provide(stream, supervisor),
      });
      getRuntime.mockReturnValue(Atom.runtime(registry));
      vi.stubGlobal("window", desktop ? { desktopBridge: { capturePage: vi.fn() } } : {});
      try {
        const stop = watchWindowControl(
          environmentId,
          createRouter({ routeTree: createRootRoute() }),
          () => false,
        );
        try {
          expect(yield* Deferred.await(reported)).toBe(desktop);
        } finally {
          stop();
        }
      } finally {
        vi.unstubAllGlobals();
      }
    }),
);

it.effect("reports a run unavailable when its handler did nothing", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("window-control-run");
    const ready = yield* Deferred.make<void>();
    const requests = yield* Queue.unbounded<unknown>();
    const responses = yield* Queue.unbounded<{ id: string; result: { kind: string } }>();
    const session = {
      client: {
        [WS_METHODS.windowControlSubscribe]: () => Stream.fromQueue(requests),
        [WS_METHODS.windowControlConsent]: () => Deferred.succeed(ready, undefined),
        [WS_METHODS.windowControlRespond]: (response: { id: string; result: { kind: string } }) =>
          Queue.offer(responses, response).pipe(Effect.asVoid),
      },
    } as unknown as RpcSession;
    const supervisor = Layer.mock(EnvironmentSupervisor.EnvironmentSupervisor)({
      session: yield* SubscriptionRef.make(Option.some(session)),
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "window",
        httpBaseUrl: "http://localhost",
        wsBaseUrl: "ws://localhost",
      }),
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    });
    const registry = Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
      entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
        new Map(),
      ),
      networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
      followStream: (_id, stream) => Stream.provide(stream, supervisor),
    });
    getRuntime.mockReturnValue(Atom.runtime(registry));
    dispatchMenuAction.mockImplementation(
      (action: string, _source: string, _section: unknown, params?: { thread?: string }) =>
        action === "terminal.toggle" ? false : params?.thread === "known" ? true : undefined,
    );
    vi.stubGlobal("window", {});
    if (!windowControlConsent.allowed) windowControlConsent.toggle();
    const stop = watchWindowControl(
      environmentId,
      createRouter({ routeTree: createRootRoute() }),
      () => false,
    );
    yield* Queue.offer(requests, "ready");
    yield* Deferred.await(ready);
    try {
      yield* Queue.offer(requests, {
        id: "missing",
        client: "cli",
        deadline: Number.POSITIVE_INFINITY,
        operation: { kind: "run", command: "thread.open", thread: "missing" },
      });
      expect((yield* Queue.take(responses)).result.kind).toBe("unavailable");
      expect(dispatchMenuAction).toHaveBeenCalledWith("thread.open", "cli", undefined, {
        thread: "missing",
      });

      yield* Queue.offer(requests, {
        id: "known",
        client: "cli",
        deadline: Number.POSITIVE_INFINITY,
        operation: { kind: "run", command: "thread.open", thread: "known", environment: "env-1" },
      });
      expect((yield* Queue.take(responses)).result.kind).toBe("run");
      expect(dispatchMenuAction).toHaveBeenCalledWith("thread.open", "cli", undefined, {
        thread: "known",
        environment: "env-1",
      });

      // A handler that did nothing (no thread, or no terminal permission) is not a success.
      yield* Queue.offer(requests, {
        id: "idle",
        client: "cli",
        deadline: Number.POSITIVE_INFINITY,
        operation: { kind: "run", command: "terminal.toggle" },
      });
      expect((yield* Queue.take(responses)).result.kind).toBe("unavailable");
    } finally {
      stop();
      dispatchMenuAction.mockReset();
      if (windowControlConsent.allowed) windowControlConsent.toggle();
      vi.unstubAllGlobals();
    }
  }),
);
