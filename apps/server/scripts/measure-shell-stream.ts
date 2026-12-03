// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalJsonInEffect:off - A host-side transport measurement prints the encoded wire sizes.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  OrchestrationV2RpcSchemas,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import {
  ACP_REGISTRY_DEFAULT_INSTANCE_ID,
  makeAcpRegistryAdapterV2,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectEnrichment from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import { materializeFixtureInput } from "../src/orchestration-v2/testkit/fixtures/shared.ts";
import { layerWithRegistry } from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";
import { subscribeOrchestrationV2Shell } from "../src/ws.ts";

const database = SqlitePersistence.layerMemory;
const eventStore = OrchestrationEventStore.layer.pipe(Layer.provide(database));
const settings = Schema.decodeSync(AcpRegistrySettings)({
  agentId: "replay-agent",
  authMethodId: "replay",
});
const agentPath = new URL("./dev-replay-agent.ts", import.meta.url).pathname;
const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
  Effect.gen(function* () {
    const selfInvocation = yield* resolveSelfInvocation();
    const adapter = yield* makeAcpRegistryAdapterV2({
      instanceId: ACP_REGISTRY_DEFAULT_INSTANCE_ID,
      settings,
      environment: {},
      selfInvocation,
      makeRuntime: Effect.fn("measureShellStream.makeRuntime")(function* (runtimeInput) {
        const { processEnvironment: _processEnvironment, ...input } = runtimeInput;
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            ...input,
            spawn: {
              command: process.execPath,
              args: ["--experimental-strip-types", agentPath],
              cwd: input.cwd,
              env: process.env,
            },
          }),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      }),
    });
    return [adapter];
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      TestProviderHost.layer().pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
      NodeServices.layer,
      NodeCrypto.layer,
      IdAllocator.layer,
      BotActionGuard.layerLinkAllowAll,
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({ resolve: () => Effect.die("unused") }),
    ),
  ),
);

const encode = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeShell.output),
);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const program = Effect.gen(function* () {
  const workspace = yield* checkpointWorkspace("shell-stream-measurement");
  const modelSelection = { instanceId: ProviderInstanceId.make("acpRegistry"), model: "showcase" };
  const fixture = yield* materializeFixtureInput({
    scenario: "shell-stream-measurement",
    fixtureInput: { steps: [{ type: "message", text: "Showcase" }] },
    driver: ProviderDriverKind.make("acpRegistry"),
    modelSelection,
  });
  const runtime = layerWithRegistry(
    { name: "shell-stream-measurement", runtimePolicyOverride: { cwd: workspace } },
    registry,
    { databaseLayer: database },
  );
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const changes = yield* PubSub.unbounded();
    const ready = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const messages: Array<OrchestrationV2ShellStreamItem> = [];
    const receivedAt: Array<number> = [];
    const threadManagement = ThreadManagement.ThreadManagementService.of({
      getThreadShell: orchestrator.getThreadShell,
      getShellSnapshot: orchestrator.getShellSnapshot,
      listActiveShellIndex: orchestrator.listActiveShellIndex,
      listActiveSubagentThreadIds: orchestrator.listActiveSubagentThreadIds,
      readShellSnapshot: orchestrator.readShellSnapshot,
    } as ThreadManagement.ThreadManagementService["Service"]);
    const stream = yield* subscribeOrchestrationV2Shell({ requestCompletionMarker: true }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, threadManagement),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedNone,
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    const subscriber = yield* stream.pipe(
      Stream.runForEach((item) =>
        Effect.gen(function* () {
          messages.push(item);
          if (item.kind === "synchronized") yield* Deferred.succeed(ready, undefined);
          if (item.kind === "thread.updated") receivedAt.push(Date.now());
          if (item.kind !== "thread.updated") return;
          if (item.thread.pendingRuntimeRequest !== null) {
            yield* orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("shell-measure-approve"),
              threadId: item.thread.id,
              requestId: item.thread.pendingRuntimeRequest.id,
              decision: "accept",
            });
          }
          if (item.thread.status === "completed" || item.thread.status === "failed") {
            yield* Deferred.succeed(finished, undefined);
          }
        }),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(ready);
    for (const command of fixture.commands) yield* orchestrator.dispatch(command);
    yield* Deferred.await(finished);
    yield* Fiber.interrupt(subscriber);
    const threadUpdates = messages.filter((item) => item.kind === "thread.updated");
    if (process.env.SHELL_MEASURE_DUMP === "1") {
      yield* Effect.promise(() =>
        import("node:fs").then((fs) =>
          fs.writeFileSync(
            "/tmp/shell-updates-full.json",
            JSON.stringify(
              threadUpdates.map((item, index) => ({
                ...encode(item),
                receivedAt: receivedAt[index],
              })),
            ),
          ),
        ),
      );
    }
    const fieldBytes: Record<string, number> = {};
    let total = 0;
    for (const item of threadUpdates) {
      const encoded = encode(item) as { thread: Record<string, unknown> };
      total += bytes({ _tag: "Chunk", requestId: 0, values: [encoded] });
      for (const [field, value] of Object.entries(encoded.thread)) {
        fieldBytes[field] = (fieldBytes[field] ?? 0) + bytes(field) + 1 + bytes(value);
      }
    }
    return JSON.stringify(
      {
        count: threadUpdates.length,
        bytes: total,
        fields: Object.fromEntries(Object.entries(fieldBytes).sort((a, b) => b[1] - a[1])),
      },
      null,
      2,
    );
  }).pipe(Effect.provide(runtime), Effect.provide(eventStore), Effect.provide(database));
}).pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, IdAllocator.layer)),
);

console.log(await Effect.runPromise(program));
