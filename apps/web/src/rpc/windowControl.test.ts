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
import { Deferred, Effect, Layer, Option, Stream, SubscriptionRef } from "effect";
import { Atom } from "effect/reactivity";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const { getRuntime } = vi.hoisted(() => ({ getRuntime: vi.fn() }));
vi.mock("../connection/runtime", () => ({
  get connectionAtomRuntime() {
    return getRuntime();
  },
}));
vi.mock("../shortcuts/dispatcher", () => ({ dispatchMenuAction: vi.fn(), hasMenuAction: vi.fn() }));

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
