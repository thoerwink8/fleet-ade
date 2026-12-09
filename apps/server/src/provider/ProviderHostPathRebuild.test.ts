import { it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { assert } from "vite-plus/test";

import { HostPathSettled } from "../os-jank.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderHostPathRebuild from "./ProviderHostPathRebuild.ts";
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
}) {
  const rebuilt: Array<ReadonlyArray<ProviderInstanceId>> = [];
  const scope = yield* Scope.make();
  yield* Layer.build(
    ProviderHostPathRebuild.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providersFixture),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
          rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderHostPathRebuild.ProviderLiveSessions, {
          hasLiveSession: (instanceId) => Effect.succeed(input.busy(instanceId)),
        }),
      ),
    ),
  ).pipe(Scope.provide(scope), Effect.provideService(HostPathSettled, input.settled));
  return { rebuilt, scope };
});

it.effect("rebuilds idle enabled instances once the launch PATH read grew PATH", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<boolean>();
    const { rebuilt, scope } = yield* start({
      settled: Deferred.await(gate),
      busy: (instanceId) => instanceId === id("claude-busy"),
    });

    // The read has not finished: nothing is rebuilt, whoever probes meanwhile.
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, []);

    yield* Deferred.succeed(gate, true);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    // Missing and idle installed instances; not the disabled one, not the one with a live session.
    assert.deepStrictEqual(rebuilt, [[id("missing"), id("claude-idle")]]);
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

it.effect("keeps instances with a live session on their old PATH", () =>
  Effect.gen(function* () {
    const { rebuilt } = yield* start({ settled: Effect.succeed(true), busy: () => true });
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.deepStrictEqual(rebuilt, []);
  }),
);

it.effect("finds a live session in the projection and ignores stopped and errored ones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const row = (sessionId: string, instanceId: string, status: string) =>
      sql`INSERT INTO orchestration_v2_projection_provider_sessions
        (provider_session_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
        VALUES (${sessionId}, ${"thread"}, ${instanceId}, ${"claudeAgent"}, ${instanceId}, ${status}, ${"2026-01-01T00:00:00.000Z"}, ${"{}"})`;
    yield* row("a", "claude-busy", "running");
    yield* row("b", "claude-idle", "stopped");
    yield* row("c", "claude-idle", "error");
    yield* row("d", "starting-one", "starting");

    const sessions = yield* ProviderHostPathRebuild.ProviderLiveSessions;
    assert.strictEqual(yield* sessions.hasLiveSession(id("claude-busy")), true);
    assert.strictEqual(yield* sessions.hasLiveSession(id("starting-one")), true);
    assert.strictEqual(yield* sessions.hasLiveSession(id("claude-idle")), false);
    assert.strictEqual(yield* sessions.hasLiveSession(id("nobody")), false);
  }).pipe(
    Effect.provide(
      ProviderHostPathRebuild.layerLiveSessionsFromProjection.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("treats a failed session lookup as a live session", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_v2_projection_provider_sessions`;
    const sessions = yield* ProviderHostPathRebuild.ProviderLiveSessions;
    assert.strictEqual(yield* sessions.hasLiveSession(id("claude-idle")), true);
  }).pipe(
    Effect.provide(
      ProviderHostPathRebuild.layerLiveSessionsFromProjection.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);
