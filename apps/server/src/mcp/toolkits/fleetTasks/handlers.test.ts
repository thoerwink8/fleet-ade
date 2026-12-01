import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  FleetTaskCreateResult,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as CoordinatorTerm from "../../../ledger/coordinatorTerm.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as FleetClaims from "../../../ledger/FleetClaims.ts";
import * as FleetTasks from "../../../ledger/FleetTasks.ts";
import * as FleetRedispatch from "../../../ledger/FleetRedispatch.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as SqlClient from "effect/sql/SqlClient";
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
const serverLayer = (enabled: boolean) =>
  McpHttpServer.layerFleetTasksToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(FleetClaims.layerForTest()),
    Layer.provide(Layer.succeed(FleetRedispatch.FleetRedispatchConfigService, { enabled })),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const called = server.callTool({ name: "fleet_task_create", arguments: args });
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
    return { isError: outcome.success.isError === true, result: JSON.parse(text) };
  });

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

it.effect("开关关着：工具列表里没有 fleet_task_create", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerFleetTasksToolkit,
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

        Layer.provide(FleetClaims.layerForTest()),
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
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer coordinatorToken",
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
      expect(body.result.tools.map((tool) => tool.name)).not.toContain("fleet_task_create");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("开关开着：协调者本机会话看得到，关联过来的会话和协调者在别处时的本机会话看不到", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const claimsContext = yield* Layer.build(FleetClaims.layerForTest());
      const terms = Context.get(claimsContext, CoordinatorTerm.CoordinatorTerm);
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerFleetTasksToolkit,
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
        Layer.provide(Layer.succeedContext(claimsContext)),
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
      const listedTools = (token: string) =>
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

      expect(yield* listedTools("coordinatorToken")).toContain("fleet_task_create");
      expect(yield* listedTools("linkedToken")).not.toContain("fleet_task_create");

      // The coordinator moves to another machine: the same local session loses the tool.
      yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, 1, "machine-b");
      expect(yield* listedTools("coordinatorToken")).not.toContain("fleet_task_create");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("调用一次：结果码原样映射，refused 经过真实编码和解码", () =>
  Effect.gen(function* () {
    yield* seedRoot;
    const create = vi.mocked(FleetTasks.create);
    create.mockClear();
    const created = yield* call(coordinatorSession, input);
    expect(create).toHaveBeenCalledTimes(1);
    const [, , passedFleetId, passedInput] = create.mock.calls[0]!;
    expect(passedFleetId).toBe(environmentId);
    expect(passedInput).toEqual(input);
    expect(created.isError).toBe(false);
    expect(created.result).toEqual({
      outcome: "created",
      dispatch: "assigned",
      environmentId: "machine-b",
      attempt: 1,
    });

    const mismatch = yield* call(coordinatorSession, { ...input, message: "something else" });
    expect(mismatch.isError).toBe(false);
    expect(decodeFleetTaskCreateResult(mismatch.result)).toEqual({
      outcome: "refused",
      reason: "spec-mismatch",
    });
  }).pipe(Effect.provide(serverLayer(true))),
);

it.effect("同 key 同 message 调两次：第二次回 existing", () =>
  Effect.gen(function* () {
    yield* seedRoot;
    const first = yield* call(coordinatorSession, input);
    const second = yield* call(coordinatorSession, input);
    expect(second.result).toEqual({ ...first.result, outcome: "existing" });
  }).pipe(Effect.provide(serverLayer(true))),
);
