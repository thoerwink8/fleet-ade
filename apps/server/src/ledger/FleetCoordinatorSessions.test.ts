import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as LedgerDb from "./LedgerDb.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetCoordinatorSessions from "./FleetCoordinatorSessions.ts";

const decodeServerSettings = Schema.decodeSync(ServerSettings);

const selfId = EnvironmentId.make("self-env");
const peerId = EnvironmentId.make("peer-env");
const at = DateTime.makeUnsafe(1_700_000_000_000);

const shell = (threadId: ThreadId): OrchestrationV2ThreadShell => ({
  id: threadId,
  projectId: ProjectId.make("project-1"),
  title: `Shell ${threadId}`,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "auto",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
});

const writeTerm = (term: number, coordinatorId: EnvironmentId) =>
  Effect.gen(function* () {
    const terms = yield* CoordinatorTerm.CoordinatorTerm;
    yield* terms.observe(CoordinatorTerm.FLEET_TERM_KEY, term, coordinatorId);
  });

class StubLaunchError extends Schema.TaggedError<StubLaunchError>()("StubLaunchError", {}) {
  override get message(): string {
    return "stub launch failed";
  }
}

const configuredSettings = decodeServerSettings({
  projectSettingsOverrides: {
    "scratch-project": {
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "test-model",
      },
    },
  },
});

const makeTestEnv = Effect.gen(function* () {
  const shells = yield* Ref.make(new Map<ThreadId, OrchestrationV2ThreadShell>());
  const sealed = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const launches = yield* Ref.make<
    ReadonlyArray<{ readonly title: string; readonly text: string }>
  >([]);
  const launchCounter = yield* Ref.make(0);
  const storedSettings = yield* Ref.make(configuredSettings);
  const launchFailure = yield* Ref.make<StubLaunchError | null>(null);

  const stateDir = yield* Effect.promise(async () => {
    const { mkdtempSync, mkdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fleet-coordinator-sessions-test-"));
    mkdirSync(join(dir, "userdata"), { recursive: true });
    return dir;
  }).pipe(Effect.orDie);
  const derivedPaths = ServerConfig.deriveServerPaths(stateDir, undefined).pipe(
    Effect.provide(NodeServices.layer),
    Effect.orDie,
  );
  const config = yield* derivedPaths.pipe(
    Effect.map(
      (paths) =>
        ({
          ...paths,
          logLevel: "Error",
          traceMinLevel: "Info",
          traceTimingEnabled: false,
          traceBatchWindowMs: 200,
          traceMaxBytes: 10 * 1024 * 1024,
          traceMaxFiles: 10,
          otlpTracesUrl: undefined,
          otlpMetricsUrl: undefined,
          otlpLogsUrl: undefined,
          otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
          otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
          otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
          otelEnvironment: OtelEnvironment.none,
          cwd: process.cwd(),
          baseDir: stateDir,
          mode: "web",
          autoBootstrapProjectFromCwd: false,
          logWebSocketEvents: false,
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          port: 0,
          host: undefined,
          desktopBootstrapToken: undefined,
          staticDir: undefined,
          devUrl: undefined,
          devAllowedOrigins: [],
          noBrowser: false,
          startupPresentation: "browser",
        }) as never,
    ),
  );
  const sqlite = LedgerDb.layer.pipe(
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, config),
    sqlite,
    CoordinatorTerm.layer.pipe(Layer.provideMerge(sqlite)),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(selfId),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: selfId,
        label: "测试机",
      } as never),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: ((threadId: ThreadId) =>
        Ref.get(shells).pipe(Effect.map((known) => known.get(threadId) ?? null))) as never,
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      dispatch: ((command: { readonly type: string; readonly threadId?: ThreadId }) =>
        Effect.gen(function* () {
          if (command.type === "thread.seal" && command.threadId !== undefined) {
            yield* Ref.update(sealed, (list) => [...list, command.threadId as ThreadId]);
          }
          return { sequence: 0, results: [] };
        })) as never,
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      ensureScratchProject: Effect.succeed({
        projectId: ProjectId.make("scratch-project"),
      } as never) as never,
      namedProjectsRoot: "",
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: "codex",
          models: ["test-model"],
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
        },
      ] as never),
    }),
    Layer.mock(ServerSettingsService.ServerSettingsService)({
      getSettings: Ref.get(storedSettings),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: ((input: {
        readonly title: string;
        readonly initialMessage: { readonly text: string };
      }) =>
        Effect.gen(function* () {
          const failure = yield* Ref.get(launchFailure);
          if (failure !== null) return yield* failure;
          const n = yield* Ref.updateAndGet(launchCounter, (n) => n + 1);
          const threadId = ThreadId.make(`launched-thread-${n}`);
          yield* Ref.update(launches, (list) => [
            ...list,
            { title: input.title, text: input.initialMessage.text },
          ]);
          yield* Ref.update(shells, (known) => new Map(known).set(threadId, shell(threadId)));
          return { threadId } as never;
        })) as never,
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: () => Effect.succeed(null) as never,
    }),
  );

  const testLayer = FleetCoordinatorSessions.layer.pipe(Layer.provideMerge(dependencies));
  return { testLayer, shells, sealed, launches, storedSettings, launchFailure };
});

it.effect("currentSession is null when this machine does not hold the term", () =>
  Effect.gen(function* () {
    const env = yield* makeTestEnv;
    yield* Effect.gen(function* () {
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      yield* writeTerm(2, peerId);
      expect(yield* sessions.currentSession).toBeNull();
    }).pipe(Effect.provide(env.testLayer));
  }),
);

it.effect("predecessorDigest is the empty digest when no session is sealed", () =>
  Effect.gen(function* () {
    const env = yield* makeTestEnv;
    yield* Effect.gen(function* () {
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      const digest = yield* sessions.predecessorDigest;
      expect(digest.threadId).toBeNull();
      expect(digest.lastProgress).toBeNull();
      expect(digest.title).toBeNull();
    }).pipe(Effect.provide(env.testLayer));
  }),
);

it.effect("predecessorDigest reads the newest sealed session's shell", () =>
  Effect.gen(function* () {
    const env = yield* makeTestEnv;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      const threadId = ThreadId.make("sealed-thread");
      yield* Ref.update(env.shells, (known) =>
        new Map(known).set(threadId, { ...shell(threadId), title: "上一任协调者会话" }),
      );
      yield* sql`
        INSERT INTO fleet_coordinator_sessions (thread_id, created_at, sealed)
        VALUES ('sealed-thread', '2026-01-01T00:00:00.000Z', 1)
      `;
      const digest = yield* sessions.predecessorDigest;
      expect(digest.threadId).toBe("sealed-thread");
      expect(digest.title).toBe("上一任协调者会话");
      expect(digest.sessionRun).toBe("idle");
    }).pipe(Effect.provide(env.testLayer));
  }),
);

it.effect("reconcile launches a coordinator session and registers it when the term is held", () =>
  Effect.gen(function* () {
    const env = yield* makeTestEnv;
    yield* Effect.gen(function* () {
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      yield* writeTerm(1, selfId);
      yield* sessions.reconcile();
      const current = yield* sessions.currentSession;
      expect(current?.threadId).toBe("launched-thread-1");
      const launchList = yield* Ref.get(env.launches);
      expect(launchList).toHaveLength(1);
      expect(launchList[0]?.title).toBe("协调者会话");
      expect(launchList[0]?.text).toContain("你现在是机群协调者。");
    }).pipe(Effect.provide(env.testLayer));
  }),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  ProcessRunner.ProcessRunner.pipe(
    Effect.flatMap((runner) => runner.run({ command: "git", args: ["-C", cwd, ...args] })),
    Effect.provide(ProcessRunner.layer),
  );

const layerGitWorkflow = GitWorkflow.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
);

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

// Real scratch discovery, with project rows kept in a ref. Launch stays a stub so the
// assertion is the session path, not provider startup.
const makeFolderEnv = (baseDir: string) =>
  Effect.gen(function* () {
    const projects = yield* Ref.make(new Map<string, ProjectId>());
    const launches = yield* Ref.make<
      ReadonlyArray<{ readonly title: string; readonly text: string; readonly projectId: string }>
    >([]);
    const launchCounter = yield* Ref.make(0);
    const folders = ManagedProjectFolders.layer.pipe(
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          bootstrap: ((input: { readonly workspaceRoot: string; readonly projectId: ProjectId }) =>
            Ref.modify(projects, (known) => {
              const existing = known.get(input.workspaceRoot);
              if (existing !== undefined) {
                return [{ project: { id: existing }, created: false } as never, known];
              }
              const next = new Map(known).set(input.workspaceRoot, input.projectId);
              return [{ project: { id: input.projectId }, created: true } as never, next];
            })) as never,
          update: (() => Effect.void) as never,
        }),
      ),
      Layer.provideMerge(layerGitWorkflow),
      Layer.provideMerge(layerRealGit),
      Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const testLayer = FleetCoordinatorSessions.layer.pipe(
      Layer.provideMerge(folders),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(selfId),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId: selfId,
              label: "测试机",
            } as never),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (() => Effect.succeed(null)) as never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (() => Effect.succeed({ sequence: 0, results: [] })) as never,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              {
                instanceId: ProviderInstanceId.make("codex"),
                driver: "codex",
                models: ["test-model"],
                enabled: true,
                installed: true,
                auth: { status: "authenticated" },
              },
            ] as never),
          }),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(
              decodeServerSettings({
                defaultModelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "test-model",
                },
              }),
            ),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: ((input: {
              readonly projectId: ProjectId;
              readonly title: string;
              readonly initialMessage: { readonly text: string };
            }) =>
              Effect.gen(function* () {
                const n = yield* Ref.updateAndGet(launchCounter, (current) => current + 1);
                yield* Ref.update(launches, (list) => [
                  ...list,
                  {
                    title: input.title,
                    text: input.initialMessage.text,
                    projectId: input.projectId,
                  },
                ]);
                return { threadId: ThreadId.make(`folder-thread-${n}`) } as never;
              })) as never,
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: () => Effect.succeed(null) as never,
          }),
        ),
      ),
    );
    return { testLayer, launches, projects };
  });

const workspaceForLaunch = (
  projects: Map<string, ProjectId>,
  projectId: string,
): string | undefined => {
  for (const [workspace, id] of projects) {
    if (id === projectId) return workspace;
  }
  return undefined;
};

it.effect(
  "reconcile creates a coordinator session when the T3 home is outside any Git repository",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-coord-home-" });
        const probed = yield* git(baseDir, ["rev-parse", "--show-toplevel"]);
        expect(probed.code).not.toBe(0);
        const env = yield* makeFolderEnv(baseDir);
        yield* Effect.gen(function* () {
          const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          yield* writeTerm(1, selfId);
          yield* sessions.reconcile();
          expect(yield* sessions.currentSession).not.toBeNull();
          const launchList = yield* Ref.get(env.launches);
          expect(launchList.length).toBeGreaterThan(0);
          const projects = yield* Ref.get(env.projects);
          for (const launch of launchList) {
            expect(launch.title).toBe("协调者会话");
            expect(workspaceForLaunch(projects, launch.projectId)).toBe(
              path.resolve(baseDir, "scratch"),
            );
          }
          expect(yield* fileSystem.exists(path.join(baseDir, "coordinator"))).toBe(false);
          expect(Option.isSome(yield* folders.scratchRoot)).toBe(true);
        }).pipe(Effect.provide(env.testLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reconcile creates a coordinator session when the T3 home is inside a Git repository",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-coord-repo-" });
        yield* git(checkout, ["init", "--quiet"]);
        const baseDir = path.join(checkout, ".t3");
        yield* fileSystem.makeDirectory(baseDir);
        const env = yield* makeFolderEnv(baseDir);
        yield* Effect.gen(function* () {
          const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          yield* writeTerm(1, selfId);
          yield* sessions.reconcile();
          expect(yield* sessions.currentSession).not.toBeNull();
          const launchList = yield* Ref.get(env.launches);
          expect(launchList.length).toBeGreaterThan(0);
          const projects = yield* Ref.get(env.projects);
          const checkoutPath = yield* fileSystem.realPath(checkout);
          for (const launch of launchList) {
            expect(launch.title).toBe("协调者会话");
            const workspace = workspaceForLaunch(projects, launch.projectId);
            expect(workspace).toBeDefined();
            const toplevel = (yield* git(workspace!, [
              "rev-parse",
              "--show-toplevel",
            ])).stdout.trim();
            const workspacePath = yield* fileSystem.realPath(workspace!);
            expect(yield* fileSystem.realPath(toplevel)).toBe(workspacePath);
            expect(workspacePath).not.toBe(checkoutPath);
          }
          expect(Option.isNone(yield* folders.scratchRoot)).toBe(true);
          const unavailable = yield* Effect.flip(folders.ensureScratchProject);
          expect(unavailable._tag).toBe("ScratchUnavailableError");
        }).pipe(Effect.provide(env.testLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reconcile seals the open session once the term moves to another machine", () =>
  Effect.gen(function* () {
    const env = yield* makeTestEnv;
    yield* Effect.gen(function* () {
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      yield* writeTerm(1, selfId);
      yield* sessions.reconcile();
      const before = yield* sessions.currentSession;
      expect(before).not.toBeNull();
      yield* writeTerm(2, peerId);
      yield* sessions.reconcile();
      expect(yield* sessions.currentSession).toBeNull();
      const sealedList = yield* Ref.get(env.sealed);
      expect(sealedList).toContain(before?.threadId);
    }).pipe(Effect.provide(env.testLayer));
  }),
);

it.effect(
  "logs each coordinator session failure once until the reason changes or it recovers",
  () => {
    const errors: string[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Error") errors.push(String(message));
    });
    return Effect.gen(function* () {
      const env = yield* makeTestEnv;
      const layer = env.testLayer.pipe(
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      );
      yield* Effect.gen(function* () {
        const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
        yield* Ref.set(env.storedSettings, decodeServerSettings({}));
        yield* writeTerm(1, selfId);
        yield* TestClock.adjust("90 seconds");
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain("No model is configured for new threads.");

        yield* Ref.set(env.storedSettings, configuredSettings);
        yield* Ref.set(env.launchFailure, new StubLaunchError());
        yield* TestClock.adjust("90 seconds");
        expect(errors).toHaveLength(2);
        expect(errors[1]).toContain("launch:StubLaunchError");

        yield* Ref.set(env.launchFailure, null);
        yield* TestClock.adjust("30 seconds");
        expect(yield* sessions.currentSession).not.toBeNull();
        expect(errors).toHaveLength(2);

        yield* writeTerm(2, peerId);
        yield* TestClock.adjust("30 seconds");
        expect(yield* sessions.currentSession).toBeNull();
        expect(errors).toHaveLength(2);

        yield* Ref.set(env.storedSettings, decodeServerSettings({}));
        yield* writeTerm(3, selfId);
        yield* TestClock.adjust("90 seconds");
        expect(errors).toHaveLength(3);
        expect(errors[2]).toContain("No model is configured for new threads.");
      }).pipe(Effect.provide(layer));
    });
  },
);

it.effect("reports recovery only after a pass that actually created the session", () => {
  const infos: string[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Info") infos.push(String(message));
  });
  const recovered = () => infos.filter((line) => line.includes("recovered"));
  return Effect.gen(function* () {
    const env = yield* makeTestEnv;
    const layer = env.testLayer.pipe(
      Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
    );
    yield* Effect.gen(function* () {
      const sessions = yield* FleetCoordinatorSessions.FleetCoordinatorSessions;
      yield* Ref.set(env.storedSettings, decodeServerSettings({}));
      yield* writeTerm(1, selfId);
      yield* TestClock.adjust("30 seconds");
      expect(yield* sessions.currentSession).toBeNull();

      // The term moves away: this pass reconciles fine but tries nothing, so it is not a recovery.
      yield* writeTerm(2, peerId);
      yield* TestClock.adjust("60 seconds");
      expect(recovered()).toHaveLength(0);

      yield* Ref.set(env.storedSettings, configuredSettings);
      yield* writeTerm(3, selfId);
      yield* TestClock.adjust("30 seconds");
      expect(yield* sessions.currentSession).not.toBeNull();
      expect(recovered()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });
});
