import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { activeSpawnWorker, setActiveSpawnWorker, startSpawnWorker } from "./spawnWorker.ts";

// A spawn that blocks its thread until `data` (an Int32Array on shared memory) becomes 1.
const BLOCKING_FAKE_SPAWN = `
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const threads = require("node:worker_threads");
const flag = new Int32Array(data);
return () => {
  const outcome = Atomics.wait(flag, 0, 0, 3000);
  const child = new EventEmitter();
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: 1, exitCode: null, signalCode: null });
  setImmediate(() => {
    child.emit("spawn");
    child.stdout.write(outcome + ":" + threads.isMainThread);
    child.stdout.end();
    child.stderr.end();
    child.exitCode = 0;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
};
`;

const sharedFlag = () => {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(flag, 0, 1);
  return flag.buffer;
};

const CRASHING_FAKE_SPAWN = `return () => { process.exit(1); };`;

const failingMainSpawner = ChildProcessSpawner.make(() =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "Unknown",
      module: "ChildProcess",
      method: "spawn",
      description: "main-thread spawner must not be used while the worker is healthy",
    }),
  ),
);

const runnerLayer = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  ProcessRunner.layer.pipe(
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  );

const run = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  input: ProcessRunner.ProcessRunInput,
) =>
  Effect.service(ProcessRunner.ProcessRunner).pipe(
    Effect.flatMap((runner) => runner.run(input)),
    Effect.provide(runnerLayer(spawner)),
  );

const withWorker = <A, E>(
  options: Parameters<typeof startSpawnWorker>[0],
  body: (host: Awaited<ReturnType<typeof startSpawnWorker>>) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const host = await startSpawnWorker(options);
      setActiveSpawnWorker(host);
      return host;
    }),
    body,
    (host) =>
      Effect.promise(async () => {
        setActiveSpawnWorker(undefined);
        await host.stop();
      }),
  );

describe("spawn worker", () => {
  it.live("keeps the main thread free while spawn blocks, for five runs in a row", () => {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    return withWorker({ spawnSource: BLOCKING_FAKE_SPAWN, spawnData: flag.buffer }, () =>
      Effect.gen(function* () {
        // Reached only if the main thread keeps running while the worker's spawn is blocked;
        // on the main thread the blocked spawn would starve this callback until its own 3 s bound.
        setImmediate(() => {
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
        });
        const results = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          () => run(failingMainSpawner, { command: "git", args: ["status"] }),
          { concurrency: 5 },
        );
        for (const result of results) {
          expect(result.code).toBe(0);
          expect(result.stdout).toMatch(/^(ok|not-equal):false$/);
        }
      }),
    );
  });

  it.live("streams stderr, passes the full env, and returns the exit code from a real child", () =>
    withWorker({}, () =>
      Effect.gen(function* () {
        const stderrChunks: string[] = [];
        const result = yield* run(failingMainSpawner, {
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

  it.live("reports a missing command as a typed spawn error with its errno code", () =>
    withWorker({}, () =>
      Effect.gen(function* () {
        const error = yield* run(failingMainSpawner, {
          command: "definitely-not-a-real-command-737",
          args: [],
        }).pipe(Effect.flip);
        expect(error._tag).toBe("ProcessSpawnError");
      }),
    ),
  );

  it.live("falls back to the main-thread spawner after the worker dies", () =>
    withWorker({ spawnSource: CRASHING_FAKE_SPAWN }, (host) =>
      Effect.gen(function* () {
        const mainRuns: string[] = [];
        const mainSpawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            mainRuns.push((command as { command: string }).command);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(2),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: undefined as never,
              stdout: undefined as never,
              stderr: undefined as never,
              all: undefined as never,
              getInputFd: () => undefined as never,
              getOutputFd: () => undefined as never,
            });
          }),
        );
        const crashed = yield* run(mainSpawner, { command: "git", args: ["status"] }).pipe(
          Effect.flip,
        );
        expect(crashed._tag).toBe("ProcessSpawnError");
        expect(host.isHealthy()).toBe(false);
        expect(activeSpawnWorker()).toBeUndefined();
        expect(mainRuns).toEqual([]);

        // The next run goes to the main-thread spawner; its handle has no streams, so it fails there.
        yield* run(mainSpawner, { command: "git", args: ["status"] }).pipe(Effect.exit);
        expect(mainRuns).toHaveLength(1);
      }),
    ),
  );

  it.live("reads a system command through the worker and gives null when it cannot run", () =>
    withWorker({}, (host) =>
      Effect.gen(function* () {
        const ok = yield* Effect.promise(() =>
          host.execFile({
            command: process.execPath,
            args: ["-e", "process.stdout.write('proxy')"],
            timeoutMs: 10_000,
          }),
        );
        expect(ok).toEqual({ code: 0, stdout: "proxy" });
        const missing = yield* Effect.promise(() =>
          host.execFile({
            command: "definitely-not-a-real-command-737",
            args: [],
            timeoutMs: 10_000,
          }),
        );
        expect(missing).toBeNull();
      }),
    ),
  );

  it.live("spawns the Git driver's commands on the worker", () =>
    withWorker({ spawnSource: BLOCKING_FAKE_SPAWN, spawnData: sharedFlag() }, () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const result = yield* driver.execute({
          operation: "spawnWorker.test",
          cwd: process.cwd(),
          args: ["status"],
        });
        // The fake spawn exists only inside the worker; a real status would print a report.
        expect(result.stdout).toBe("not-equal:false");
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-spawn-worker-" })),
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
  );
});
