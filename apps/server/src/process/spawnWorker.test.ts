import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { layerOffload, ShortLivedProcess, type SpawnWorkerOptions } from "./spawnWorker.ts";

// A spawn that never starts a process and reports whether it ran off the main thread.
const THREAD_REPORTING_SPAWN = `
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const threads = require("node:worker_threads");
return () => {
  const child = new EventEmitter();
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: 1, exitCode: null, signalCode: null });
  setImmediate(() => {
    child.emit("spawn");
    child.stdout.write("worker:" + !threads.isMainThread);
    child.stdout.end();
    child.stderr.end();
    child.exitCode = 0;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};
`;

// Like THREAD_REPORTING_SPAWN, but reports which worker thread ran the spawn.
const THREAD_ID_SPAWN = THREAD_REPORTING_SPAWN.replace(
  '"worker:" + !threads.isMainThread',
  '"thread:" + threads.threadId',
);

const CRASHING_SPAWN = `return () => { process.exit(1); };`;

const spawnFailure = (description: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "spawn",
    description,
  });

const unreachableSpawner = ChildProcessSpawner.make(() =>
  Effect.fail(spawnFailure("the wrapped spawner must not be used while the worker is healthy")),
);

const countingSpawner = (calls: string[]) =>
  ChildProcessSpawner.make((command) =>
    Effect.suspend(() => {
      calls.push((command as { command: string }).command);
      return Effect.fail(spawnFailure("wrapped spawner"));
    }),
  );

const offloadLayer = (
  options: SpawnWorkerOptions,
  inner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  layerOffload(options).pipe(
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, inner)),
  );

/** Builds the worker-backed spawner and a ProcessRunner on top of it once, for several runs. */
const withRunner = <A, E>(
  options: SpawnWorkerOptions,
  inner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  body: (services: {
    readonly run: ProcessRunner.ProcessRunner["Service"]["run"];
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const spawnerLayer = offloadLayer(options, inner);
    const context = yield* Layer.build(
      Layer.merge(spawnerLayer, ProcessRunner.layer.pipe(Layer.provide(spawnerLayer))),
    );
    return yield* body({
      run: Context.get(context, ProcessRunner.ProcessRunner).run,
      spawner: Context.get(context, ChildProcessSpawner.ChildProcessSpawner),
    });
  }).pipe(Effect.scoped);

describe("spawn worker", () => {
  it.live("spawns five runProcess calls on the worker thread", () =>
    withRunner({ spawnSource: THREAD_REPORTING_SPAWN }, unreachableSpawner, ({ run }) =>
      Effect.gen(function* () {
        const results = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          () => run({ command: "git", args: ["status"] }),
          { concurrency: 5 },
        );
        for (const result of results) {
          expect(result.code).toBe(0);
          expect(result.stdout).toBe("worker:true");
        }
      }),
    ),
  );

  it.live("layers built in one process share a single worker until the last one closes", () =>
    Effect.gen(function* () {
      const spawnOnWorker = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(ChildProcess.make("git", []));
            return yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (acc, chunk) => acc + chunk,
              ),
            );
          }),
        ).pipe(Effect.provideService(ShortLivedProcess, true));
      const options = { spawnSource: THREAD_ID_SPAWN };
      const outer = yield* Layer.build(offloadLayer(options, unreachableSpawner));
      const innerScope = yield* Scope.make();
      const inner = yield* Layer.buildWithScope(
        offloadLayer(options, unreachableSpawner),
        innerScope,
      );
      const outerSpawner = Context.get(outer, ChildProcessSpawner.ChildProcessSpawner);
      const innerSpawner = Context.get(inner, ChildProcessSpawner.ChildProcessSpawner);
      const fromOuter = yield* spawnOnWorker(outerSpawner);
      const fromInner = yield* spawnOnWorker(innerSpawner);
      expect(fromOuter).toMatch(/^thread:[1-9]/);
      expect(fromInner).toBe(fromOuter);
      // Closing one layer must not stop the worker the other still uses.
      yield* Scope.close(innerScope, Exit.void);
      expect(yield* spawnOnWorker(outerSpawner)).toBe(fromOuter);
    }).pipe(Effect.scoped),
  );

  it.live("leaves spawns that are not marked short-lived on the wrapped spawner", () => {
    const calls: string[] = [];
    return withRunner({}, countingSpawner(calls), ({ spawner }) =>
      Effect.gen(function* () {
        const failure = yield* Effect.scoped(
          spawner.spawn(ChildProcess.make("agent-cli", [])),
        ).pipe(Effect.flip);
        expect(failure._tag).toBe("PlatformError");
        expect(calls).toEqual(["agent-cli"]);
        // Marked spawns go to the worker, so the wrapped spawner sees nothing more.
        yield* Effect.scoped(spawner.spawn(ChildProcess.make("short-lived", []))).pipe(
          Effect.provideService(ShortLivedProcess, true),
          Effect.exit,
        );
        expect(calls).toEqual(["agent-cli"]);
      }),
    );
  });

  it.live("streams stderr, passes the full env, and returns the exit code from a real child", () =>
    withRunner({}, unreachableSpawner, ({ run }) =>
      Effect.gen(function* () {
        const stderrChunks: string[] = [];
        const result = yield* run({
          command: process.execPath,
          args: [
            "-e",
            "process.stderr.write('warn');process.stdout.write(process.env.SPAWN_WORKER_PROBE);process.exit(3)",
          ],
          env: { SPAWN_WORKER_PROBE: "from-main" },
          onStderrChunk: (chunk) => stderrChunks.push(Buffer.from(chunk).toString()),
        });
        expect(result.stdout).toBe("from-main");
        expect(result.stderr).toBe("warn");
        expect(result.code).toBe(3);
        expect(stderrChunks.join("")).toBe("warn");
      }),
    ),
  );

  it.live(
    "reports a missing command as a typed spawn error without exposing redacted arguments",
    () =>
      withRunner({}, unreachableSpawner, ({ run, spawner }) =>
        Effect.gen(function* () {
          const error = yield* run({
            command: "definitely-not-a-real-command-737",
            args: [],
          }).pipe(Effect.flip);
          expect(error._tag).toBe("ProcessSpawnError");

          const redacted = yield* Effect.scoped(
            spawner.spawn(
              ChildProcess.make("definitely-not-a-real-command-737", [
                Redacted.make("s3cret-token"),
              ]),
            ),
          ).pipe(Effect.provideService(ShortLivedProcess, true), Effect.flip);
          expect(JSON.stringify(redacted)).not.toContain("s3cret-token");
        }),
      ),
  );

  it.live("runs prepareCommand exactly once per spawn, before the command is sent", () => {
    let prepared = 0;
    return withRunner(
      {
        prepareCommand: (command) => {
          prepared += 1;
          (command as { options: ChildProcess.CommandOptions }).options = {
            ...command.options,
            env: { ...command.options.env, SPAWN_WORKER_PREPARED: "yes" },
          };
        },
      },
      unreachableSpawner,
      ({ run }) =>
        Effect.gen(function* () {
          const result = yield* run({
            command: process.execPath,
            args: ["-e", "process.stdout.write(String(process.env.SPAWN_WORKER_PREPARED))"],
            env: {},
          });
          expect(result.stdout).toBe("yes");
          expect(prepared).toBe(1);
        }),
    );
  });

  it.live("ends the child when the run is interrupted", () =>
    withRunner({}, unreachableSpawner, ({ run }) =>
      Effect.gen(function* () {
        const reportedPid = yield* Deferred.make<number>();
        const fiber = yield* Effect.forkChild(
          run({
            command: process.execPath,
            args: ["-e", "console.log(process.pid);setInterval(() => {}, 1000)"],
            onStdoutChunk: (chunk) => {
              Deferred.doneUnsafe(
                reportedPid,
                Effect.succeed(Number(Buffer.from(chunk).toString().trim())),
              );
            },
          }),
        );
        const pid = yield* Deferred.await(reportedPid);
        yield* Fiber.interrupt(fiber);
        // Interruption resolves only after the worker reported the child's exit.
        expect(() => process.kill(pid, 0)).toThrow();
      }),
    ),
  );

  it.live("falls back to the wrapped spawner after the worker dies", () => {
    const calls: string[] = [];
    return withRunner({ spawnSource: CRASHING_SPAWN }, countingSpawner(calls), ({ run }) =>
      Effect.gen(function* () {
        const crashed = yield* run({ command: "git", args: ["status"] }).pipe(Effect.flip);
        expect(crashed._tag).toBe("ProcessSpawnError");
        expect(calls).toEqual([]);

        yield* run({ command: "git", args: ["status"] }).pipe(Effect.exit);
        expect(calls).toHaveLength(1);
      }),
    );
  });

  it.live("spawns the Git driver's commands on the worker", () => {
    const spawnerLayer = offloadLayer({ spawnSource: THREAD_REPORTING_SPAWN }, unreachableSpawner);
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const result = yield* driver.execute({
        operation: "spawnWorker.test",
        cwd: process.cwd(),
        args: ["status"],
      });
      // The fake spawn exists only inside the worker; a real status would print a report.
      expect(result.stdout).toBe("worker:true");
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-spawn-worker-" })),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, spawnerLayer)),
        ),
      ),
    );
  });

  it.live("does not report a missing working directory as a missing Git executable", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const error = yield* driver
        .execute({
          operation: "spawnWorker.test",
          cwd: "Z:/spawn-worker-737/does/not/exist",
          args: ["status"],
        })
        .pipe(Effect.flip);
      expect(error.reason).not.toBe("executable_not_found");
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-spawn-worker-" })),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              offloadLayer({}, unreachableSpawner),
            ),
          ),
        ),
      ),
    ),
  );
});
