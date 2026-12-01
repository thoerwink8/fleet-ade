import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  FleetClaimsError,
  FleetTaskCreateResult,
  FleetTaskControlResult,
  type FleetTaskControlInput,
  type FleetTaskControlRefusal,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as CoordinatorTerm from "../../../ledger/coordinatorTerm.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as FleetClaims from "../../../ledger/FleetClaims.ts";
import * as FleetTasks from "../../../ledger/FleetTasks.ts";
import * as FleetRedispatch from "../../../ledger/FleetRedispatch.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as FleetTaskControl from "../../../ledger/FleetTaskControl.ts";
import * as PeerChallengeRegistry from "../../../peer/PeerChallengeRegistry.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import * as ServerSettings from "../../../serverSettings.ts";

// Wraps the real create so a test can read the arguments the handler passed.
vi.mock("../../../ledger/FleetTasks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../ledger/FleetTasks.ts")>();
  return { ...actual, create: vi.fn(actual.create) };
});

const decodeFleetTaskCreateResult = Schema.decodeUnknownSync(FleetTaskCreateResult);
const decodeFleetTaskControlResult = Schema.decodeUnknownSync(FleetTaskControlResult);

const environmentId = EnvironmentId.make("coordinator");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The coordinator's own session: a thread on this machine, not a linked client. */
const coordinatorSession: McpInvocationContext.McpThreadInvocationScope = {
  environmentId,
  requestNamespace: "coordinator-session",
  thread: {
    threadId: ThreadId.make("thread-coordinator"),
    providerSessionId: "provider-session-coordinator",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** Another machine over its peer link. environmentId stays local; the peer is on the client. */
const linkedSession = (caller: string): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${caller}`,
  thread: undefined,
  client: {
    sessionId: `session-${caller}`,
    label: caller,
    access: "full-access",
    linked: true,
    environmentId: caller,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: "fleet_task_create" | "fleet_task_stop" | "fleet_task_redispatch",
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const called = server.callTool({ name, arguments: args });
    const outcome = yield* Effect.result(
      Effect.provideService(
        Effect.provideService(called, McpInvocationContext.McpInvocationContext, scope),
        McpSchema.McpServerClient,
        mcpClient,
      ),
    );
    if (outcome._tag === "Failure") return yield* Effect.die(outcome.failure);
    const text = outcome.success.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    const isError = outcome.success.isError === true;
    return { isError, text, result: isError ? undefined : JSON.parse(text) };
  });

const isFleetClaimsError = Schema.is(FleetClaimsError);

/** A recording `FleetTaskControl` stand-in: typed in full, returning queued results. */
const controlDouble = () => {
  const queues: Record<"stop" | "redispatch", Array<FleetTaskControlResult | FleetClaimsError>> = {
    stop: [],
    redispatch: [],
  };
  const calls: Record<"create" | "stop" | "redispatch", Array<unknown>> = {
    create: [],
    stop: [],
    redispatch: [],
  };
  const fallback: FleetTaskControlResult = {
    outcome: "done",
    claim: {
      attempt: 1,
      taskStatus: "cancelled",
      state: "released",
      holderEnvironment: "machine-b",
      leaseUntil: "2026-01-01T00:00:00.000Z",
    },
  };
  const handle = (method: "stop" | "redispatch") => (input: FleetTaskControlInput) => {
    calls[method].push(input);
    const queued = queues[method].shift();
    if (queued !== undefined) {
      return isFleetClaimsError(queued) ? Effect.fail(queued) : Effect.succeed(queued);
    }
    return Effect.succeed(fallback);
  };
  return {
    queues,
    calls,
    control: FleetTaskControl.FleetTaskControl.of({
      create: (createInput) =>
        Effect.sync(() => {
          calls.create.push(createInput);
          return { outcome: "created" as const, dispatch: "no-machine" as const };
        }),
      stop: handle("stop"),
      redispatch: handle("redispatch"),
    }),
  };
};

const serverLayerWithControl = (
  enabled: boolean,
  control: FleetTaskControl.FleetTaskControl["Service"],
) =>
  McpHttpServer.layerFleetTasksToolkit.pipe(
    Layer.provide(BotActionGuard.layerAllowAll),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(FleetClaims.layerForTest()),
    Layer.provide(Layer.succeed(FleetTaskControl.FleetTaskControl, control)),
    Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled })),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );

/** The namespace of a call whose scope the transport lost on the way in. */
const scopeLostNamespace = "scope-lost";

/** A context typed as holding McpInvocationContext that holds nothing. */
const noScope = Context.makeUnsafe<McpInvocationContext.McpInvocationContext>(new Map());

/** Like the in-process server, but a call whose scope is marked lost reaches the visibility gate with no McpInvocationContext at all. */
const layerScopeLossMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(
            scope.requestNamespace === scopeLostNamespace
              ? Effect.updateContext(
                  effect,
                  (context: Context.Context<McpInvocationContext.McpInvocationContext>) =>
                    Context.merge(
                      Context.omit(McpInvocationContext.McpInvocationContext)(context),
                      noScope,
                    ),
                )
              : effect,
            McpInvocationContext.McpInvocationContext,
            scope,
          ),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

/** Same as above, on the scope-loss server. */
const serverLayerWithoutContextMiddleware = (
  control: FleetTaskControl.FleetTaskControl["Service"],
) =>
  McpHttpServer.layerFleetTasksToolkit.pipe(
    Layer.provide(BotActionGuard.layerAllowAll),
    Layer.provideMerge(layerScopeLossMcpServer),
    Layer.provideMerge(FleetClaims.layerForTest()),
    Layer.provide(Layer.succeed(FleetTaskControl.FleetTaskControl, control)),
    Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true })),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );

const serverLayerRealControl = McpHttpServer.layerFleetTasksToolkit.pipe(
  Layer.provide(BotActionGuard.layerAllowAll),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(FleetTaskControl.layerForTest()),
  Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true })),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
);

const seedRoot = Effect.gen(function* () {
  const terms = yield* CoordinatorTerm.CoordinatorTerm;
  const claims = yield* FleetClaims.FleetClaims;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO repos (owner, name) VALUES ('example', 'one')`;
  yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
  yield* claims.claim(
    { sessionId: "machine-a", environmentId: "machine-a" },
    { repo: "example/one", issue: 7, taskId: "root", idempotencyKey: "claim-root" },
  );
  yield* claims.heartbeat("machine-b", {
    sequence: 1,
    leases: [],
    accepts: { repos: ["example/one"] },
  });
});

const input = {
  repo: "example/one",
  issue: 7,
  taskId: "child-a",
  parentTaskId: "root",
  title: "Child A",
  message: "do the thing",
};

const registrationLayer = McpHttpServer.layerFleetTasksToolkit.pipe(
  Layer.provide(BotActionGuard.layerAllowAll),
  Layer.provideMerge(FleetTaskControl.layerForTest()),
);

const listTools = (httpClient: HttpClient.HttpClient, token: string) =>
  Effect.gen(function* () {
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    const initialize = yield* httpClient.post("/mcp", {
      headers,
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    const listed = yield* httpClient.post("/mcp", {
      headers: {
        ...headers,
        "mcp-session-id": initialize.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
        "application/json",
      ),
    });
    const body = (yield* listed.json) as {
      readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
    };
    return body.result.tools.map((tool) => tool.name);
  });

it.effect("开关关着：三个工具都不出现，别的工具不受影响", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerFleetClaimsToolkit.pipe(
          Layer.provideMerge(registrationLayer),
          Layer.provide(PeerChallengeRegistry.layer),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(token === "coordinatorToken" ? coordinatorSession : undefined),
          }),
        ),
        Layer.provide(
          Layer.mock(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer linkedToken"
                  ? linkedSession("machine-b")
                  : undefined,
              ),
          }),
        ),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: false }),
        ),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const names = yield* listTools(httpClient, "coordinatorToken");
      expect(names).not.toContain("fleet_task_create");
      expect(names).not.toContain("fleet_task_stop");
      expect(names).not.toContain("fleet_task_redispatch");
      // The gate hides its own toolkit only: over a link, unrelated fleet tools stay listed.
      const linkedNames = yield* listTools(httpClient, "linkedToken");
      expect(linkedNames).toContain("fleet_claim");
      expect(linkedNames).not.toContain("fleet_task_stop");
      expect(linkedNames).not.toContain("fleet_task_redispatch");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("开关开着：协调者本机会话看得到，关联过来的会话和协调者在别处时的本机会话看不到", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registrationsContext = yield* Layer.build(FleetTaskControl.layerForTest());
      const terms = Context.get(registrationsContext, CoordinatorTerm.CoordinatorTerm);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerFleetTasksToolkit.pipe(Layer.provide(BotActionGuard.layerAllowAll)),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(token === "coordinatorToken" ? coordinatorSession : undefined),
          }),
        ),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer linkedToken"
                  ? linkedSession("machine-b")
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.succeedContext(
            Context.pick(
              SqlClient.SqlClient,
              FleetClaims.FleetClaims,
              CoordinatorTerm.CoordinatorTerm,
              FleetTaskControl.FleetTaskControl,
            )(registrationsContext),
          ),
        ),
        Layer.provide(
          Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true }),
        ),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;

      // This machine is the coordinator at term 1: its own session sees all three.
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
      expect(yield* listTools(httpClient, "coordinatorToken")).toContain("fleet_task_create");
      expect(yield* listTools(httpClient, "coordinatorToken")).toContain("fleet_task_stop");
      expect(yield* listTools(httpClient, "coordinatorToken")).toContain("fleet_task_redispatch");
      expect(yield* listTools(httpClient, "linkedToken")).not.toContain("fleet_task_create");
      expect(yield* listTools(httpClient, "linkedToken")).not.toContain("fleet_task_stop");
      expect(yield* listTools(httpClient, "linkedToken")).not.toContain("fleet_task_redispatch");
      // The coordinator moves to another machine: the same local session loses the tool.
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 2, "machine-b");
      expect(yield* listTools(httpClient, "coordinatorToken")).not.toContain("fleet_task_create");
      expect(yield* listTools(httpClient, "coordinatorToken")).not.toContain("fleet_task_stop");
      expect(yield* listTools(httpClient, "coordinatorToken")).not.toContain(
        "fleet_task_redispatch",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("没有 McpInvocationContext：三个工具都不可见，协调者和开关都满足也一样", () =>
  Effect.gen(function* () {
    const double = controlDouble();
    yield* Effect.gen(function* () {
      const terms = yield* CoordinatorTerm.CoordinatorTerm;
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "coordinator");
      const server = yield* McpServer.McpServer;
      const lostScope = { ...coordinatorSession, requestNamespace: scopeLostNamespace };
      const callWithoutScope = (name: string) =>
        Effect.result(
          Effect.provideService(
            Effect.provideService(
              server.callTool({ name, arguments: controlInput }),
              McpInvocationContext.McpInvocationContext,
              lostScope,
            ),
            McpSchema.McpServerClient,
            mcpClient,
          ),
        );
      for (const name of ["fleet_task_create", "fleet_task_stop", "fleet_task_redispatch"]) {
        const outcome = yield* callWithoutScope(name);
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "InvalidParams", message: `Tool '${name}' not found` },
        });
      }
      expect(double.calls.stop).toHaveLength(0);
      expect(double.calls.redispatch).toHaveLength(0);
      // The same machine, config and term with a scope: the gate is open.
      const visible = yield* call(coordinatorSession, "fleet_task_stop", controlInput);
      expect(visible.isError).toBe(false);
    }).pipe(Effect.provide(serverLayerWithoutContextMiddleware(double.control)));
  }),
);

it.effect("调用一次：结果码原样映射，refused 经过真实编码和解码", () =>
  Effect.gen(function* () {
    yield* seedRoot;
    const create = vi.mocked(FleetTasks.create);
    create.mockClear();
    const created = yield* call(coordinatorSession, "fleet_task_create", input);
    expect(create).toHaveBeenCalledTimes(1);
    const [, , passedFleetId, passedInput] = create.mock.calls[0]!;
    expect(passedFleetId).toBe(environmentId);
    expect(passedInput).toEqual({ ...input, activeLeaseCap: FleetTasks.MACHINE_ACTIVE_LEASE_CAP });
    expect(created.isError).toBe(false);
    expect(created.result).toEqual({
      outcome: "created",
      dispatch: "assigned",
      environmentId: "machine-b",
      attempt: 1,
    });

    const mismatch = yield* call(coordinatorSession, "fleet_task_create", {
      ...input,
      message: "something else",
    });
    expect(mismatch.isError).toBe(false);
    expect(decodeFleetTaskCreateResult(mismatch.result)).toEqual({
      outcome: "refused",
      reason: "spec-mismatch",
    });
  }).pipe(Effect.provide(serverLayerRealControl)),
);

it.effect("同 key 同 message 调两次：第二次回 existing", () =>
  Effect.gen(function* () {
    yield* seedRoot;
    const first = yield* call(coordinatorSession, "fleet_task_create", input);
    const second = yield* call(coordinatorSession, "fleet_task_create", input);
    expect(second.result).toEqual({ ...first.result, outcome: "existing" });
  }).pipe(Effect.provide(serverLayerRealControl)),
);

const controlInput = {
  repo: "example/one",
  issue: 7,
  taskId: "child-a",
  expectedAttempt: 2,
};

it.effect("fleet_task_stop：服务方法被调用恰好一次，入参逐字段对上", () =>
  Effect.gen(function* () {
    const double = controlDouble();
    const stopped = yield* call(coordinatorSession, "fleet_task_stop", controlInput).pipe(
      Effect.provide(serverLayerWithControl(true, double.control)),
    );
    expect(double.calls.stop).toHaveLength(1);
    expect(double.calls.stop[0]).toEqual(controlInput);
    expect(double.calls.redispatch).toHaveLength(0);
    expect(stopped.isError).toBe(false);
    expect(decodeFleetTaskControlResult(stopped.result)).toEqual({
      outcome: "done",
      claim: {
        attempt: 1,
        taskStatus: "cancelled",
        state: "released",
        holderEnvironment: "machine-b",
        leaseUntil: "2026-01-01T00:00:00.000Z",
      },
    });
  }),
);

it.effect("fleet_task_redispatch：服务方法被调用恰好一次，入参逐字段对上", () =>
  Effect.gen(function* () {
    const double = controlDouble();
    const redispatched = yield* call(
      coordinatorSession,
      "fleet_task_redispatch",
      controlInput,
    ).pipe(Effect.provide(serverLayerWithControl(true, double.control)));
    expect(double.calls.redispatch).toHaveLength(1);
    expect(double.calls.redispatch[0]).toEqual(controlInput);
    expect(double.calls.stop).toHaveLength(0);
    expect(redispatched.isError).toBe(false);
  }),
);

it.effect("每一种 refused 走真实编码解码原样映射，服务错误照 fleet_task_create 映射", () =>
  Effect.gen(function* () {
    const double = controlDouble();
    const refusalClaim = {
      attempt: 2,
      taskStatus: "working" as const,
      state: "running",
      holderEnvironment: "machine-a",
      leaseUntil: "2026-01-01T00:00:00.000Z",
    };
    const refused = (reason: FleetTaskControlRefusal): FleetTaskControlResult => ({
      outcome: "refused",
      reason,
      claim: refusalClaim,
    });
    double.queues.stop.push(
      refused("not-subtask"),
      refused("completed"),
      refused("not-coordinator"),
    );
    double.queues.redispatch.push(
      refused("still-running"),
      refused("no-machine"),
      refused("parent-ended"),
    );
    const layer = serverLayerWithControl(true, double.control);
    const expectRefusal = (
      name: "fleet_task_stop" | "fleet_task_redispatch",
      reason: FleetTaskControlRefusal,
    ) =>
      Effect.gen(function* () {
        const outcome = yield* call(coordinatorSession, name, controlInput).pipe(
          Effect.provide(layer),
        );
        expect(outcome.isError).toBe(false);
        expect(decodeFleetTaskControlResult(outcome.result)).toEqual(refused(reason));
      });
    yield* expectRefusal("fleet_task_stop", "not-subtask");
    yield* expectRefusal("fleet_task_stop", "completed");
    yield* expectRefusal("fleet_task_stop", "not-coordinator");
    yield* expectRefusal("fleet_task_redispatch", "still-running");
    yield* expectRefusal("fleet_task_redispatch", "no-machine");
    yield* expectRefusal("fleet_task_redispatch", "parent-ended");

    double.queues.stop.push(
      new FleetClaimsError({ reason: "storage", message: "the fleet ledger is unavailable" }),
    );
    const failed = yield* call(coordinatorSession, "fleet_task_stop", controlInput).pipe(
      Effect.provide(serverLayerWithControl(true, double.control)),
    );
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.text)).toEqual({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "the fleet ledger is unavailable",
    });

    double.queues.redispatch.push(
      new FleetClaimsError({
        reason: "not-coordinator",
        message: "this machine is not the coordinator",
      }),
    );
    const redispatchFailed = yield* call(
      coordinatorSession,
      "fleet_task_redispatch",
      controlInput,
    ).pipe(Effect.provide(serverLayerWithControl(true, double.control)));
    expect(redispatchFailed.isError).toBe(true);
    expect(JSON.parse(redispatchFailed.text)).toEqual({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "this machine is not the coordinator",
    });
  }),
);

it.effect("同一条 stop 调两次：第一次 done，第二次回幂等结果码 already", () =>
  Effect.gen(function* () {
    yield* seedRoot;
    yield* call(coordinatorSession, "fleet_task_create", input);
    const key = { repo: input.repo, issue: input.issue, taskId: input.taskId, expectedAttempt: 1 };
    const first = yield* call(coordinatorSession, "fleet_task_stop", key);
    const second = yield* call(coordinatorSession, "fleet_task_stop", key);
    expect(first.result).toMatchObject({ outcome: "done" });
    expect(second.result).toMatchObject({ outcome: "already" });
    expect(decodeFleetTaskControlResult(second.result)).toEqual(second.result);
  }).pipe(Effect.provide(serverLayerRealControl)),
);

/**
 * The toolkit as server.ts wires it: the ambient SqlClient is the orchestration
 * database, which has no fleet tables, while the fleet services carry their own
 * ledger and never export its SqlClient. The seed and the services share one
 * in-memory ledger through sqlite's shared cache.
 */
const splitLedgerFile = "file:split-ledger?mode=memory&cache=shared";
const seededLedgerServices = Layer.mergeAll(
  Layer.effect(FleetClaims.FleetClaims, FleetClaims.FleetClaims),
  Layer.effect(CoordinatorTerm.CoordinatorTerm, CoordinatorTerm.CoordinatorTerm),
  Layer.effect(FleetTaskControl.FleetTaskControl, FleetTaskControl.FleetTaskControl),
).pipe(
  Layer.provide(
    Layer.effectDiscard(seedRoot).pipe(
      Layer.provideMerge(FleetTaskControl.layerForTest(splitLedgerFile)),
    ),
  ),
);

const serverLayerSplitDatabases = McpHttpServer.layerFleetTasksToolkit.pipe(
  Layer.provide(BotActionGuard.layerAllowAll),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(seededLedgerServices),
  Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled: true })),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect(
  "fleet_task_create writes to the fleet ledger when the ambient database is another one",
  () =>
    Effect.gen(function* () {
      const created = yield* call(coordinatorSession, "fleet_task_create", input);
      expect(created.isError).toBe(false);
      expect(created.result).toMatchObject({ outcome: "created", dispatch: "assigned" });
    }).pipe(Effect.provide(serverLayerSplitDatabases)),
);
