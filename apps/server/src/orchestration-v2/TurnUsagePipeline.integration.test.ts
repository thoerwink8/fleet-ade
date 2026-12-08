import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as CodexUsageHistory from "../usage/CodexUsageHistory.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const layerDatabase = SqlitePersistence.layerMemory;

it.effect("lands a usage row end to end: adapter event, ingestion, projection, query", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("turn-usage-pipeline");
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:usage-pipeline:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native:usage-pipeline:${threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:usage-pipeline:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:usage-pipeline-turn:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.die("unused"),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:usage-pipeline");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("usage-pipeline-create"),
        threadId,
        projectId: ProjectId.make("project:usage-pipeline"),
        title: "Usage pipeline",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("usage-pipeline-message"),
        threadId,
        messageId: MessageId.make("usage-pipeline-message"),
        text: "Start",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const runningCommitted = yield* watch(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.threadId === threadId,
      );
      yield* worker.drain();
      yield* Fiber.join(runningCommitted);
      const now = yield* DateTime.now;
      const runningTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0];
      assert.isDefined(runningTurn);
      const providerTurnId = runningTurn!.id;
      const usageCommitted = yield* watch(
        (event) => event.type === "provider-turn-usage.recorded" && event.threadId === threadId,
      );
      yield* Queue.offer(events, {
        type: "turn_usage.recorded",
        driver,
        threadId,
        usage: {
          threadId,
          providerTurnId,
          driver,
          turnOrdinal: 1,
          invocationIndex: 0,
          granularity: "invocation",
          nativeInvocationId: "msg_pipeline",
          model: "test-model",
          uncachedInputTokens: 11,
          cachedInputTokens: 22,
          cacheCreationTokens: 33,
          outputTokens: 44,
          reasoningTokens: 55,
          startedAt: DateTime.formatIso(now),
          endedAt: DateTime.formatIso(DateTime.add(now, { seconds: 2 })),
          durationMs: 2000,
          reportedCostUsd: null,
        },
      });
      yield* Fiber.join(usageCommitted);
      const service = yield* UsageService.make.pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
          ),
        ),
        Effect.provideService(HostProcess.Hostname, "usage-pipeline-host"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            layerDatabase,
            Layer.mock(AntigravityUsage.AntigravityUsage)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(CodexUsageHistory.CodexUsageHistory)({}),
            NodeServices.layer,
            Layer.effect(
              ServerConfig.ServerConfig,
              ProviderReplayHarness.makeReplayServerConfig("turn-usage-pipeline").pipe(
                Effect.orDie,
              ),
            ).pipe(Layer.provide(NodeServices.layer)),
            ServerSettings.layerTest().pipe(Layer.orDie),
          ),
        ),
      );
      const result = yield* service.readThreadTurnUsage({ threadId });
      assert.lengthOf(result.records, 1);
      const [row] = result.records;
      assert.equal(row?.granularity, "invocation");
      assert.equal(row?.nativeInvocationId, "msg_pipeline");
      assert.equal(row?.uncachedInputTokens, 11);
      assert.equal(row?.cachedInputTokens, 22);
      assert.equal(row?.cacheCreationTokens, 33);
      assert.equal(row?.outputTokens, 44);
      assert.equal(row?.reasoningTokens, 55);
      assert.equal(row?.durationMs, 2000);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "turn-usage-pipeline" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { databaseLayer: layerDatabase },
        ),
      ),
    );
  }),
);
