// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Owns the worker thread that calls child_process.spawn.
/**
 * Short-lived children (git, gh, reg.exe) are spawned from a worker thread. On Windows
 * CreateProcess sometimes blocks for hundreds of milliseconds, and `child_process.spawn` runs it
 * synchronously on the calling thread, so on the main thread every stall lands on the event loop.
 * Long-lived streaming children (agent CLIs, terminals) keep spawning on the main thread.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as NodeSink from "@effect/platform-node/NodeSink";
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import { setSystemProxyExecutor } from "../network/systemProxy.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CommandLine from "effect/process/CommandLine";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

interface SpawnRequest {
  readonly t: "spawn";
  readonly id: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Record<string, string | undefined> | undefined;
  readonly shell: boolean | string | undefined;
  readonly detached: boolean;
  readonly windowsHide: boolean;
}

type WorkerReply =
  | { readonly t: "spawned"; readonly id: number; readonly pid: number }
  | {
      readonly t: "error";
      readonly id: number;
      readonly message: string;
      readonly code?: string;
      readonly errno?: number;
      readonly syscall?: string;
    }
  | { readonly t: "stdout" | "stderr"; readonly id: number; readonly chunk: Uint8Array }
  | {
      readonly t: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: string | null;
    }
  | { readonly t: "close"; readonly id: number };

// Eval'd CommonJS: the worker has no bundled entry file. `spawnSource` lets tests replace spawn.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const childProcess = require("node:child_process");
const spawnImpl = workerData.spawnSource
  ? new Function("require", "data", workerData.spawnSource)(require, workerData.spawnData)
  : childProcess.spawn;
const entries = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const postChunk = (t, id, data) => {
  const chunk = new Uint8Array(data);
  post({ t, id, chunk }, [chunk.buffer]);
};
// The POSIX branches only run in tests and on other platforms; the server enables the worker on Windows.
const killTree = (entry, signal) => {
  const { child } = entry;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    childProcess.execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    if (entry.detached) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
};
const start = (m) => {
  let child;
  try {
    child = spawnImpl(m.command, m.args, {
      cwd: m.cwd,
      env: m.env,
      shell: m.shell,
      detached: m.detached,
      windowsHide: m.windowsHide,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    post({ t: "error", id: m.id, message: String(error && error.message || error), code: error && error.code });
    return;
  }
  const entry = { child, detached: m.detached, timer: undefined };
  entries.set(m.id, entry);
  child.on("error", (error) => {
    post({ t: "error", id: m.id, message: error.message, code: error.code, errno: error.errno, syscall: error.syscall });
  });
  child.on("spawn", () => post({ t: "spawned", id: m.id, pid: child.pid }));
  child.stdout.on("data", (data) => postChunk("stdout", m.id, data));
  child.stderr.on("data", (data) => postChunk("stderr", m.id, data));
  child.stdin.on("error", () => {});
  child.on("exit", (code, signal) => {
    clearTimeout(entry.timer);
    post({ t: "exit", id: m.id, code, signal });
    if (code !== 0 && code !== null && m.detached && process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
    }
  });
  child.on("close", () => {
    entries.delete(m.id);
    post({ t: "close", id: m.id });
  });
};
parentPort.on("message", (m) => {
  if (m.t === "spawn") return start(m);
  const entry = entries.get(m.id);
  if (!entry) return;
  if (m.t === "stdin") entry.child.stdin.write(m.chunk);
  else if (m.t === "stdinEnd") entry.child.stdin.end();
  else if (m.t === "kill") {
    killTree(entry, m.signal);
    if (m.forceKillAfterMs !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => killTree(entry, "SIGKILL"), m.forceKillAfterMs);
    }
  }
});
parentPort.postMessage({ t: "ready" });
`;

const KILL_GRACE_MS = 1_000;

export interface SpawnWorkerOptions {
  /** Test seam: JS function body that receives `require` and `data` (spawnData) and returns the `spawn` the worker calls. */
  readonly spawnSource?: string | undefined;
  readonly spawnData?: unknown;
  /** Runs on the main thread just before a command is handed to the worker (network environment). */
  readonly prepareCommand?: ((command: ChildProcess.StandardCommand) => void) | undefined;
}

export interface SpawnWorkerHost {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  /** False once the worker thread has died; callers then spawn on the main thread. */
  readonly isHealthy: () => boolean;
  /** Spawn `command args`, buffer stdout, resolve null on any failure or timeout. */
  readonly execFile: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs: number;
  }) => Promise<{ readonly code: number | null; readonly stdout: string } | null>;
  readonly stop: () => Promise<void>;
}

const unwrap = (value: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const errnoReason = (code: string | undefined) =>
  code === "ENOENT"
    ? "NotFound"
    : code === "EACCES" || code === "EPERM"
      ? "PermissionDenied"
      : code === "EBUSY"
        ? "Busy"
        : "Unknown";

const toSpawnError = (
  command: ChildProcess.StandardCommand,
  reply: Extract<WorkerReply, { t: "error" }>,
  platform: NodeJS.Platform,
) =>
  PlatformError.systemError({
    _tag: errnoReason(reply.code),
    module: "ChildProcess",
    method: "spawn",
    // Redacted arguments stay redacted, as in Effect's own spawner.
    pathOrDescriptor: CommandLine.display([command.command, ...command.args], {
      format: platform === "win32" ? "windows" : "posix",
    }),
    syscall: reply.syscall,
    cause: Object.assign(new Error(reply.message), {
      code: reply.code,
      errno: reply.errno,
      syscall: reply.syscall,
    }),
  });

/** Marks a spawn as short-lived so the server's spawner may run it on the spawn worker. */
export class ShortLivedProcess extends Context.Reference<boolean>("t3/process/ShortLivedProcess", {
  defaultValue: () => false,
}) {}

function startSpawnWorker(options: SpawnWorkerOptions = {}): Promise<SpawnWorkerHost> {
  return new Promise((resolveHost, rejectHost) => {
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: { spawnSource: options.spawnSource, spawnData: options.spawnData },
    });
    const platform = HostProcess.Platform.defaultValue();
    let healthy = false;
    let nextId = 0;
    const listeners = new Map<number, (reply: WorkerReply) => void>();
    const livePids = new Map<number, number>();

    // The worker's children outlive it, so the main thread ends the ones it knows about.
    const killLiveChildren = () => {
      for (const pid of livePids.values()) {
        if (platform === "win32") {
          NodeChildProcess.execFile(
            "taskkill",
            ["/pid", String(pid), "/T", "/F"],
            { windowsHide: true },
            () => {},
          );
        } else {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      livePids.clear();
    };

    const die = (reason: string) => {
      const wasHealthy = healthy;
      healthy = false;
      killLiveChildren();
      if (!wasHealthy) rejectHost(new Error(reason));
      for (const [id, listener] of listeners) {
        listener({ t: "error", id, message: reason, code: "EWORKERDIED" });
        listener({ t: "exit", id, code: null, signal: "SIGKILL" });
        listener({ t: "close", id });
      }
      listeners.clear();
    };
    worker.on("error", (error) => die(`spawn worker failed: ${error.message}`));
    worker.on("exit", () => die("spawn worker exited"));
    worker.on("message", (reply: WorkerReply | { readonly t: "ready" }) => {
      if (reply.t === "ready") {
        healthy = true;
        resolveHost(host);
        return;
      }
      if (reply.t === "spawned") livePids.set(reply.id, reply.pid);
      else if (reply.t === "close") livePids.delete(reply.id);
      listeners.get(reply.id)?.(reply);
    });
    worker.unref();

    const request = (
      id: number,
      listener: (reply: WorkerReply) => void,
      message: SpawnRequest,
    ): boolean => {
      if (!healthy) return false;
      listeners.set(id, listener);
      worker.postMessage(message);
      return true;
    };

    const spawn = Effect.fn("SpawnWorker.spawn")(function* (command: ChildProcess.Command) {
      if (command._tag !== "StandardCommand") {
        return yield* PlatformError.badArgument({
          module: "ChildProcess",
          method: "spawn",
          description: "The spawn worker runs single commands only",
        });
      }
      options.prepareCommand?.(command);
      const { options: commandOptions } = command;
      // Effect checks the working directory before spawning, so a missing one is a
      // FileSystem error and not an executable that cannot be found.
      const cwd =
        commandOptions.cwd === undefined
          ? undefined
          : yield* Effect.tryPromise({
              try: () => NodeFSP.access(commandOptions.cwd as string),
              catch: (error) =>
                PlatformError.systemError({
                  _tag: errnoReason((error as NodeJS.ErrnoException).code),
                  module: "FileSystem",
                  method: "access",
                  pathOrDescriptor: commandOptions.cwd as string,
                  syscall: (error as NodeJS.ErrnoException).syscall,
                  cause: error,
                }),
            }).pipe(Effect.as(NodePath.resolve(commandOptions.cwd)));
      // The worker's own process.env is a copy from when it started, so always send the full one.
      const env: Record<string, string | undefined> =
        commandOptions.env === undefined || commandOptions.extendEnv === true
          ? { ...process.env }
          : {};
      for (const [key, value] of Object.entries(commandOptions.env ?? {})) {
        if (value === undefined) delete env[key];
        else env[key] = unwrap(value);
      }
      const detached = commandOptions.detached ?? platform !== "win32";
      const id = nextId++;
      const stdout = new NodeStream.PassThrough();
      const stderr = new NodeStream.PassThrough();
      const exitSignal = Deferred.makeUnsafe<readonly [number | null, string | null]>();
      const spawned = Deferred.makeUnsafe<number, PlatformError.PlatformError>();
      let exited = false;
      let pid = 0;

      const onReply = (reply: WorkerReply) => {
        switch (reply.t) {
          case "spawned":
            pid = reply.pid;
            Deferred.doneUnsafe(spawned, Effect.succeed(reply.pid));
            break;
          case "error":
            Deferred.doneUnsafe(spawned, Effect.fail(toSpawnError(command, reply, platform)));
            break;
          case "stdout":
            stdout.write(reply.chunk);
            break;
          case "stderr":
            stderr.write(reply.chunk);
            break;
          case "exit":
            exited = true;
            Deferred.doneUnsafe(exitSignal, Effect.succeed([reply.code, reply.signal] as const));
            break;
          case "close":
            listeners.delete(id);
            stdout.end();
            stderr.end();
            break;
        }
      };

      const accepted = request(id, onReply, {
        t: "spawn",
        id,
        command: command.command,
        args: command.args.map(unwrap),
        cwd,
        env,
        shell: commandOptions.shell,
        detached,
        windowsHide: commandOptions.windowsHide ?? !detached,
      });
      if (!accepted) {
        return yield* toSpawnError(
          command,
          {
            t: "error",
            id,
            message: "spawn worker is not running",
            code: "EWORKERDIED",
          },
          platform,
        );
      }

      const forceKillAfterMs =
        commandOptions.forceKillAfter === undefined
          ? undefined
          : Duration.toMillis(Duration.fromInputUnsafe(commandOptions.forceKillAfter));
      const signalWorker = (signal: string) => {
        if (healthy) {
          worker.postMessage({ t: "kill", id, signal, forceKillAfterMs });
        }
      };
      const terminate = (killOptions?: ChildProcess.KillOptions | undefined) =>
        Effect.suspend(() => {
          if (exited) return Effect.void;
          signalWorker(killOptions?.killSignal ?? commandOptions.killSignal ?? "SIGTERM");
          return Deferred.await(exitSignal).pipe(
            Effect.timeoutOption(
              Duration.millis((forceKillAfterMs ?? 0) + KILL_GRACE_MS + KILL_GRACE_MS),
            ),
            Effect.asVoid,
          );
        });

      yield* Effect.acquireRelease(
        Deferred.await(spawned).pipe(
          Effect.onInterrupt(() => terminate()),
          Effect.onError(() => Effect.sync(() => listeners.delete(id))),
        ),
        () => terminate(),
      );

      const stdinWritable = new NodeStream.Writable({
        write(chunk: Uint8Array, _encoding, callback) {
          if (healthy) worker.postMessage({ t: "stdin", id, chunk: new Uint8Array(chunk) });
          callback();
        },
        final(callback) {
          if (healthy) worker.postMessage({ t: "stdinEnd", id });
          callback();
        },
      });
      const stdinSink = NodeSink.fromWritable({
        evaluate: () => stdinWritable,
        onError: (cause) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "fromWritable(stdin)",
            pathOrDescriptor: command.command,
            cause,
          }),
        endOnDone: true,
        encoding: "utf-8",
      });
      const readable = (source: NodeStream.PassThrough, name: string) =>
        EffectNodeStream.fromReadable({
          evaluate: () => source,
          onError: (cause) =>
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: `fromReadable(${name})`,
              pathOrDescriptor: command.command,
              cause,
            }),
        });
      const stdoutStream = readable(stdout, "stdout");
      const stderrStream = readable(stderr, "stderr");

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(pid),
        exitCode: Deferred.await(exitSignal).pipe(
          Effect.flatMap(([code, signal]) =>
            code !== null
              ? Effect.succeed(ChildProcessSpawner.ExitCode(code))
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "ChildProcess",
                    method: "exitCode",
                    pathOrDescriptor: command.command,
                    description: `Process interrupted due to receipt of signal: '${signal}'`,
                  }),
                ),
          ),
        ),
        isRunning: Effect.sync(() => !exited),
        kill: terminate,
        stdin: stdinSink,
        stdout: stdoutStream,
        stderr: stderrStream,
        all: Stream.merge(stdoutStream, stderrStream),
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    });

    const execFile: SpawnWorkerHost["execFile"] = (input) =>
      new Promise((resolve) => {
        const id = nextId++;
        const chunks: Uint8Array[] = [];
        let code: number | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (
          value: { readonly code: number | null; readonly stdout: string } | null,
        ) => {
          clearTimeout(timer);
          listeners.delete(id);
          resolve(value);
        };
        const accepted = request(
          id,
          (reply) => {
            if (reply.t === "stdout") chunks.push(reply.chunk);
            else if (reply.t === "error") finish(null);
            else if (reply.t === "exit") code = reply.code;
            else if (reply.t === "close") {
              finish({ code, stdout: Buffer.concat(chunks).toString("utf8") });
            }
          },
          {
            t: "spawn",
            id,
            command: input.command,
            args: input.args,
            cwd: undefined,
            env: { ...process.env },
            shell: false,
            detached: false,
            windowsHide: true,
          },
        );
        if (!accepted) return finish(null);
        timer = setTimeout(() => {
          worker.postMessage({ t: "kill", id, signal: "SIGKILL" });
          finish(null);
        }, input.timeoutMs);
      });

    const host: SpawnWorkerHost = {
      spawner: ChildProcessSpawner.make(spawn),
      isHealthy: () => healthy,
      execFile,
      stop: async () => {
        healthy = false;
        killLiveChildren();
        await worker.terminate();
      },
    };
  });
}

interface SharedWorker {
  refs: number;
  started: Promise<SpawnWorkerHost | undefined> | undefined;
}

// The CLI runtime and the server build their own layers in one process; both use this one worker.
let sharedWorker: SharedWorker | undefined;

const acquireShared = (): SharedWorker => {
  sharedWorker ??= { refs: 0, started: undefined };
  sharedWorker.refs += 1;
  return sharedWorker;
};

const releaseShared = async (share: SharedWorker): Promise<void> => {
  share.refs -= 1;
  if (share.refs > 0) return;
  if (sharedWorker === share) sharedWorker = undefined;
  setSystemProxyExecutor(undefined);
  await (await share.started)?.stop();
};

/**
 * Wraps a spawner: short-lived spawns go to a spawn worker while it is healthy (decided per spawn),
 * else to the wrapped spawner. The worker starts on first use and is shared by every layer built
 * in the process; the last one to close stops it. A worker that cannot start changes nothing.
 */
export const layerOffload = (options: SpawnWorkerOptions = {}) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const inner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const share = yield* Effect.acquireRelease(
        Effect.sync(() => acquireShared()),
        (acquired) => Effect.promise(() => releaseShared(acquired)),
      );
      const ensureHost = () => (share.started ??= startSpawnWorker(options).catch(() => undefined));
      setSystemProxyExecutor(async (input) => {
        const host = await ensureHost();
        return host?.isHealthy() ? host.execFile(input) : undefined;
      });
      return ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (yield* ShortLivedProcess) {
            const host = yield* Effect.promise(ensureHost);
            if (host?.isHealthy()) return yield* host.spawner.spawn(command);
          }
          return yield* inner.spawn(command);
        }),
      );
    }),
  );
