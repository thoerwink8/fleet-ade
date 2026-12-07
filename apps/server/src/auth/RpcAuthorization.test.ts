import {
  AuthEnvironmentMaintainScope,
  type AuthEnvironmentScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  ThreadId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
  ORCHESTRATION_V2_WS_METHODS,
  clientRpcRequiredScopes,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { RPC_REQUIRED_SCOPES, requiredScopeForRpcMethod } from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";
const decodeAuthorizationError = Schema.decodeUnknownEffect(EnvironmentAuthorizationError);
const encodeAuthorizationError = Schema.encodeUnknownEffect(EnvironmentAuthorizationError);

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("reads thread turn usage through the orchestration read scope, not diagnostics", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetThreadTurnUsage)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("reads per-thread usage totals through the orchestration read scope, not diagnostics", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetThreadUsage)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("does not expose fleet claim heartbeat over WS", () => {
    const heartbeatMethod = "fleetClaims.heartbeat";
    expect(WsRpcGroup.requests.has(heartbeatMethod)).toBe(false);
    expect(() => requiredScopeForRpcMethod(heartbeatMethod)).toThrow(
      `RPC method ${heartbeatMethod} has no declared authorization scope.`,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("authorizes stop and rewind through the same dispatch command scope", () => {
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.dispatchCommand)).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, undefined)).toEqual(
      [],
    );
    const dispatch = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatch === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatch.payloadSchema);
    for (const command of [
      { type: "thread.stop", commandId: "stop-1", threadId: "thread-1" },
      {
        type: "checkpoint.rollback",
        commandId: "rollback-1",
        threadId: "thread-1",
        scopeId: "scope-1",
        checkpointId: "checkpoint-1",
      },
      {
        type: "thread.stop-and-rollback",
        commandId: "stop-rewind-1",
        threadId: "thread-1",
        turnCount: 0,
      },
      {
        type: "thread.pending-rollback.cancel",
        commandId: "cancel-rewind-1",
        threadId: "thread-1",
      },
    ]) {
      expect(Exit.isSuccess(decode(command))).toBe(true);
    }
    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.resume",
          commandId: "resume-1",
          threadId: "thread-1",
          requestId: "rollback-1",
        }),
      ),
    ).toBe(true);
  });

  it("guards bot commands through the dispatch command payload", () => {
    const dispatch = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatch === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatch.payloadSchema);
    for (const command of [
      { type: "bot.pause", commandId: "pause-1", botId: "bot-1", threadId: "thread-1" },
      { type: "bot.resume", commandId: "resume-1", botId: "bot-1", threadId: "thread-1" },
      {
        type: "bot.switch-thread",
        commandId: "switch-1",
        botId: "bot-1",
        threadId: "thread-1",
        targetThreadId: "thread-2",
      },
      {
        type: "bot.rotate-session",
        commandId: "rotate-1",
        botId: "bot-1",
        threadId: "thread-1",
        targetThreadId: "thread-2",
        reason: "manual",
      },
      {
        type: "bot.held-action.resolve",
        commandId: "resolve-1",
        threadId: "thread-1",
        heldActionId: "held-1",
        resolution: "approve",
      },
    ]) {
      expect(Exit.isSuccess(decode(command))).toBe(true);
      expect(clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command)).toEqual(
        [AuthOrchestrationOperateScope],
      );
    }
    // Recording and spending a permit are the bot guard's own: a client cannot send them.
    for (const type of ["bot.held-action.record", "bot.held-action.consume"]) {
      expect(
        Exit.isFailure(
          decode({
            type,
            commandId: "internal-1",
            threadId: "thread-1",
            heldActionId: "held-1",
            botId: "bot-1",
            category: "delete",
            ruleId: "rule",
            summary: "summary",
            fingerprint: "print",
          }),
        ),
      ).toBe(true);
    }
  });

  it("lets readers list recently deleted threads but restore and purge need operate scope", () => {
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.getRecentlyDeleted)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.dispatchCommand)).toBe(
      AuthOrchestrationOperateScope,
    );
    const dispatch = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatch === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatch.payloadSchema);
    for (const command of [
      { type: "thread.restore", commandId: "restore-1", threadId: "thread-1" },
      { type: "thread.purge", commandId: "purge-1", threadId: "thread-1" },
      {
        type: "thread.batch",
        commandId: "purge-all-1",
        operation: "purge",
        threadIds: ["thread-1"],
      },
    ]) {
      expect(Exit.isSuccess(decode(command))).toBe(true);
    }
  });

  it("lets thread readers observe and refresh checkout branches", () => {
    for (const method of [WS_METHODS.subscribeVcsBranch, WS_METHODS.vcsRefreshBranch]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });
});

describe("RPC scope middleware", () => {
  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect.each([WS_METHODS.fleetTaskStop, WS_METHODS.fleetTaskRedispatch] as const)(
  "requires operate permission for %s",
  (method) =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.fleetTaskStop | typeof WS_METHODS.fleetTaskRedispatch
          > => tag !== WS_METHODS.fleetTaskStop && tag !== WS_METHODS.fleetTaskRedispatch,
        ),
      );
      let handled = 0;
      const handlers = Layer.mergeAll(
        group.toLayerHandler(WS_METHODS.fleetTaskStop, () =>
          Effect.sync(() => {
            handled++;
            return { outcome: "refused" as const, reason: "not-subtask" as const };
          }),
        ),
        group.toLayerHandler(WS_METHODS.fleetTaskRedispatch, () =>
          Effect.sync(() => {
            handled++;
            return { outcome: "refused" as const, reason: "not-subtask" as const };
          }),
        ),
      );
      const input = { repo: "fleet-ade", issue: 105, taskId: "c2", expectedAttempt: 1 };
      expect(clientRpcRequiredScopes(method, input)).toEqual([AuthOrchestrationOperateScope]);

      const readOnly = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope])),
        ),
      );
      const rejected = yield* readOnly[method](input).pipe(Effect.flip);
      expect(rejected).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
      // The wire shape is part of the contract: the error must survive the schema's encode and decode.
      const roundTripped = yield* decodeAuthorizationError(
        yield* encodeAuthorizationError(rejected),
      );
      expect(roundTripped).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
      expect(handled).toBe(0);

      const operating = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      );
      expect(yield* operating[method](input)).toEqual({
        outcome: "refused",
        reason: "not-subtask",
      });
      expect(handled).toBe(1);
    }),
);

it.effect("requires operate permission to move a thread to another project", () =>
  Effect.gen(function* () {
    const method = WS_METHODS.threadsMoveProject;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    const input = { threadId: ThreadId.make("thread"), projectId: ProjectId.make("project") };
    let handled = 0;
    const handler = group.toLayerHandler(method, () =>
      Effect.sync(() => {
        handled++;
        return { projectId: input.projectId, cwd: "/work" };
      }),
    );
    expect(clientRpcRequiredScopes(method, input)).toEqual([AuthOrchestrationOperateScope]);

    const readOnly = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.mergeAll(handler, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(yield* readOnly[method](input).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthOrchestrationOperateScope,
    });
    expect(handled).toBe(0);

    const operating = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    expect(yield* operating[method](input)).toEqual({ projectId: input.projectId, cwd: "/work" });
    expect(handled).toBe(1);
  }),
);

it.effect("requires operate permission to mark child drift as a false positive", () =>
  Effect.gen(function* () {
    const method = ORCHESTRATION_V2_WS_METHODS.markChildDriftFalsePositive;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(method, () =>
            Effect.sync(() => {
              handled = true;
              return {};
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    expect(clientRpcRequiredScopes(method, { threadId: "child" })).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* client[method]({ threadId: ThreadId.make("child") }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

it.effect("requires operate permission to tidy command speech", () =>
  Effect.gen(function* () {
    const method = ORCHESTRATION_V2_WS_METHODS.commandTidySpeech;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(method, () =>
            Effect.sync(() => {
              handled = true;
              return {
                goal: "",
                done: "",
                avoid: "",
                tests: "",
                note: null,
                original: "",
                result: { _tag: "skipped" as const, reason: "off" as const },
              };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    const input = { threadId: "child", projectId: null, cwd: "/repo", text: "把解析修好" };
    expect(clientRpcRequiredScopes(method, input)).toEqual([AuthOrchestrationOperateScope]);
    expect(
      yield* client[method]({
        threadId: ThreadId.make("child"),
        projectId: null,
        cwd: "/repo",
        text: "把解析修好",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);
it.effect("requires operate permission to refresh a child summary", () =>
  Effect.gen(function* () {
    const method = ORCHESTRATION_V2_WS_METHODS.refreshChildSummary;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    let handled = 0;
    const handlers = group.toLayerHandler(method, () =>
      Effect.sync(() => {
        handled += 1;
        return {
          threadId: ThreadId.make("child"),
          parentThreadId: ThreadId.make("parent"),
          revision: 1,
          phase: "在做" as const,
          reason: "在跑",
          conclusion: null,
          needsYou: false,
          activity: "",
          goalSummary: "",
          grandchildCount: 0,
          grandchildNote: null,
          createdAtMs: 0,
          updatedAt: "2026-01-01T00:00:00.000Z",
          goal: "",
          avoid: "",
          files: [],
          latestCommand: null,
          branch: null,
          commit: null,
          prNumber: null,
          outlook: null,
          handback: null,
          summaryState: "none" as const,
          activityNote: null,
          drift: null,
          summaryFailure: null,
        };
      }),
    );
    const input = { threadId: "child" };
    expect(clientRpcRequiredScopes(method, input)).toEqual([AuthOrchestrationOperateScope]);

    const readOnly = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope])),
      ),
    );
    const rejected = yield* readOnly[method]({ threadId: ThreadId.make("child") }).pipe(
      Effect.flip,
    );
    expect(rejected).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    // The wire shape is part of the contract: the error must survive the schema's encode and decode.
    const roundTripped = yield* decodeAuthorizationError(yield* encodeAuthorizationError(rejected));
    expect(roundTripped).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationOperateScope,
    });
    expect(handled).toBe(0);

    const operating = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    expect(yield* operating[method]({ threadId: ThreadId.make("child") })).toMatchObject({
      threadId: "child",
      summaryState: "none",
    });
    expect(handled).toBe(1);
  }),
);

it.effect.each([
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.fleetSummarySubscribe,
] as const)("enforces read permission on stream %s", (method) =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          | typeof WS_METHODS.subscribeVcsBranch
          | typeof WS_METHODS.subscribeVcsStatus
          | typeof WS_METHODS.fleetSummarySubscribe
        > =>
          tag !== WS_METHODS.subscribeVcsBranch &&
          tag !== WS_METHODS.subscribeVcsStatus &&
          tag !== WS_METHODS.fleetSummarySubscribe,
      ),
    );
    let handled = 0;
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.subscribeVcsBranch, () =>
        Stream.fromEffect(
          Effect.sync(() => {
            handled++;
            return { refName: "main" };
          }),
        ),
      ),
      group.toLayerHandler(WS_METHODS.subscribeVcsStatus, () =>
        Stream.fromEffect(
          Effect.sync(() => {
            handled++;
          }),
        ).pipe(Stream.drain),
      ),
      group.toLayerHandler(WS_METHODS.fleetSummarySubscribe, () =>
        Stream.fromEffect(
          Effect.sync(() => {
            handled++;
          }),
        ).pipe(Stream.drain),
      ),
    );
    const denied = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([]))),
    );
    expect(
      yield* method === WS_METHODS.fleetSummarySubscribe
        ? Stream.runDrain(denied[method]({})).pipe(Effect.flip)
        : method === WS_METHODS.subscribeVcsBranch
          ? Stream.runDrain(denied[method]({ cwd: "/repo" })).pipe(Effect.flip)
          : Stream.runDrain(denied[method]({ cwd: "/repo" })).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(handled).toBe(0);
    const granted = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    yield* method === WS_METHODS.fleetSummarySubscribe
      ? Stream.runDrain(granted[method]({}))
      : method === WS_METHODS.subscribeVcsBranch
        ? Stream.runDrain(granted[method]({ cwd: "/repo" }))
        : Stream.runDrain(granted[method]({ cwd: "/repo" }));
    expect(handled).toBe(1);
  }),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect("does not let a settings grant create or remove providers or secret providers", () =>
    Effect.gen(function* () {
      let handled = false;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled = true;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(false);
    }),
  );
});

it.effect("keeps the Codex config listing behind the providers:manage grant", () =>
  Effect.gen(function* () {
    let handled = 0;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverListCodexConfigProviders
        > => tag !== WS_METHODS.serverListCodexConfigProviders,
      ),
    );
    const handlers = group.toLayerHandler(WS_METHODS.serverListCodexConfigProviders, () =>
      Effect.sync(() => {
        handled++;
        return [];
      }),
    );
    const denied = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthSettingsWriteScope]))),
    );
    expect(
      yield* denied[WS_METHODS.serverListCodexConfigProviders]({}).pipe(Effect.flip),
    ).toMatchObject({
      requiredPermission: AuthProvidersManageScope,
    });
    expect(handled).toBe(0);
    const granted = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthProvidersManageScope]))),
    );
    yield* granted[WS_METHODS.serverListCodexConfigProviders]({});
    expect(handled).toBe(1);
  }),
);

it.effect("keeps the Codex config import behind the providers:manage grant", () =>
  Effect.gen(function* () {
    let handled = 0;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverImportCodexConfigProvider
        > => tag !== WS_METHODS.serverImportCodexConfigProvider,
      ),
    );
    const handlers = group.toLayerHandler(WS_METHODS.serverImportCodexConfigProvider, () =>
      Effect.sync(() => {
        handled++;
        return {
          instanceId: ProviderInstanceId.make("codex_imported"),
          credential: "none" as const,
          skippedHeaderNames: [],
        };
      }),
    );
    const denied = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthSettingsWriteScope]))),
    );
    expect(
      yield* denied[WS_METHODS.serverImportCodexConfigProvider]({
        name: "relay",
        instanceId: ProviderInstanceId.make("codex_imported"),
      }).pipe(Effect.flip),
    ).toMatchObject({
      requiredPermission: AuthProvidersManageScope,
    });
    expect(handled).toBe(0);
    const granted = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthProvidersManageScope]))),
    );
    yield* granted[WS_METHODS.serverImportCodexConfigProvider]({
      name: "relay",
      instanceId: ProviderInstanceId.make("codex_imported"),
    });
    expect(handled).toBe(1);
  }),
);

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);
  }),
);

it.effect("denies a rename before the handler without settings permission", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverSetEnvironmentName
        > => tag !== WS_METHODS.serverSetEnvironmentName,
      ),
    );
    let handled = 0;
    const makeClient = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverSetEnvironmentName, () =>
              Effect.sync(() => {
                handled++;
                return { label: "Studio" };
              }),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );
    const denied = yield* makeClient([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    expect(
      yield* denied[WS_METHODS.serverSetEnvironmentName]({ name: "Studio" }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(0);
    const allowed = yield* makeClient([AuthSettingsWriteScope]);
    expect(yield* allowed[WS_METHODS.serverSetEnvironmentName]({ name: "Studio" })).toEqual({
      label: "Studio",
    });
    expect(handled).toBe(1);
  }),
);

it.effect("denies manual cleanup before the handler without settings permission", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverRunStorageCleanup
        > => tag !== WS_METHODS.serverRunStorageCleanup,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.serverRunStorageCleanup, () =>
            Effect.sync(() => {
              handled = true;
              return {
                trigger: "manual" as const,
                startedAt: "2026-10-09T12:00:00.000Z",
                finishedAt: "2026-10-09T12:00:00.000Z",
                entries: [],
                counts: { removed: 0, kept: 0, failed: 0 },
                omittedCount: 0,
                bytesFreed: 0,
              };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    expect(yield* client[WS_METHODS.serverRunStorageCleanup]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthSettingsWriteScope,
    });
    expect(handled).toBe(false);
  }),
);
