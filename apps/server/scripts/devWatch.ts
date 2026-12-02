// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off - the dev script is a plain Node process that supervises the server before any Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";

// `node --watch` restarts on any event, and Windows reports lazily flushed last-access updates as
// events, so a read restarts the server. On Windows, restart only when mtime or size really differ
// (same roots, same 200ms delay); elsewhere run the unchanged `node --watch` command.

export const DEFAULT_ENTRY = "src/bin.ts";
/** Quiet period of `node --watch` (FilesWatcher's default debounce). */
export const RESTART_DELAY_MS = 200;

export type WatchMode = "filtered" | "native";

export function defaultWatchMode(platform: NodeJS.Platform): WatchMode {
  return platform === "win32" ? "filtered" : "native";
}

export function nativeWatchArgs(entry: string): ReadonlyArray<string> {
  return [
    "--watch",
    "--watch-path=src",
    "--watch-path=../../packages",
    "--watch-path=package.json",
    entry,
  ];
}

export function watchRoots(
  serverRoot: string,
): ReadonlyArray<{ readonly path: string; readonly directory: boolean }> {
  return [
    { path: NodePath.join(serverRoot, "src"), directory: true },
    { path: NodePath.resolve(serverRoot, "../../packages"), directory: true },
    { path: NodePath.join(serverRoot, "package.json"), directory: false },
  ];
}

export interface PathStamp {
  readonly mtimeMs: number;
  readonly size: number;
}

export type ChangeVerdict = "created" | "deleted" | "modified" | "access-only";

/** Decide what an event means by comparing the path's stamp before and after it. */
export function classifyChange(
  before: PathStamp | undefined,
  after: PathStamp | undefined,
): ChangeVerdict {
  if (before === undefined && after === undefined) return "access-only";
  if (before === undefined) return "created";
  if (after === undefined) return "deleted";
  return before.mtimeMs !== after.mtimeMs || before.size !== after.size
    ? "modified"
    : "access-only";
}

function stampOf(filePath: string): PathStamp | undefined {
  try {
    const stat = NodeFS.lstatSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

// Windows paths are case-insensitive and events may spell a path differently from the walk.
function cacheKey(filePath: string, platform: NodeJS.Platform): string {
  const resolved = NodePath.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Records every path under `root` with lstat only: reading file bytes would touch last access. */
/** A stamp that remembers how the path was spelled, since cache keys may be lowercased. */
interface Entry extends PathStamp {
  readonly path: string;
}

function snapshot(root: string, platform: NodeJS.Platform): Map<string, Entry> {
  const cache = new Map<string, Entry>();
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      continue;
    }
    cache.set(cacheKey(current, platform), {
      path: current,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    });
    if (!stat.isDirectory()) continue;
    try {
      for (const name of NodeFS.readdirSync(current)) stack.push(NodePath.join(current, name));
    } catch {
      // Unreadable directory: its events fall back to "created" and restart, as before.
    }
  }
  return cache;
}

/** First path whose stamp differs between two snapshots of the same root, if any. */
function firstDifference(
  before: ReadonlyMap<string, Entry>,
  after: ReadonlyMap<string, Entry>,
): string | undefined {
  for (const [key, entry] of after) {
    if (classifyChange(before.get(key), entry) !== "access-only") return entry.path;
  }
  for (const [key, entry] of before) if (!after.has(key)) return entry.path;
  return undefined;
}

function writeLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function superviseNative(serverRoot: string, entry: string): void {
  const child = NodeChildProcess.spawn(process.execPath, [...nativeWatchArgs(entry)], {
    cwd: serverRoot,
    stdio: "inherit",
    env: process.env,
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    });
  }
  child.on("exit", (code) => process.exit(code ?? 1));
}

function superviseFiltered(serverRoot: string, entry: string, platform: NodeJS.Platform): void {
  const caches = new Map<string, Map<string, Entry>>();
  let child: NodeChildProcess.ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let trigger = "";
  let shuttingDown = false;
  let restarting = false;

  const start = (): void => {
    const spawned = NodeChildProcess.spawn(process.execPath, [entry], {
      cwd: serverRoot,
      stdio: "inherit",
      env: process.env,
    });
    child = spawned;
    spawned.on("exit", (code) => {
      if (child !== spawned || shuttingDown) return;
      child = undefined;
      writeLine(
        `${code === 0 ? "Completed" : "Failed"} running '${entry}'. Waiting for file changes before restarting...`,
      );
    });
  };

  const stop = (): Promise<void> => {
    const current = child;
    child = undefined;
    if (current === undefined || current.exitCode !== null || current.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      current.once("exit", () => resolve());
      current.kill("SIGTERM");
    });
  };

  const restart = async (): Promise<void> => {
    if (restarting) {
      schedule(trigger);
      return;
    }
    restarting = true;
    try {
      writeLine(`Change detected in '${trigger}'`);
      writeLine(`Restarting '${entry}'`);
      await stop();
      if (!shuttingDown) start();
    } finally {
      restarting = false;
    }
  };

  const schedule = (path: string): void => {
    trigger = path;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void restart();
    }, RESTART_DELAY_MS);
  };

  const onEvent = (root: string, directory: boolean, filename: string | null): void => {
    const cache = caches.get(root)!;
    // No name means the OS dropped events (a burst of reads can overflow its buffer): compare the
    // whole root with its snapshot instead of guessing.
    if (directory && (filename === null || filename.length === 0)) {
      const fresh = snapshot(root, platform);
      const changed = firstDifference(cache, fresh);
      caches.set(root, fresh);
      if (changed === undefined) writeLine(`Ignored access-only change in '${root}'`);
      else schedule(changed);
      return;
    }
    const path = directory ? NodePath.resolve(root, filename!) : root;
    const key = cacheKey(path, platform);
    const after = stampOf(path);
    const verdict = classifyChange(cache.get(key), after);
    if (after === undefined) cache.delete(key);
    else cache.set(key, { ...after, path });
    if (verdict === "access-only") {
      writeLine(`Ignored access-only change in '${path}'`);
      return;
    }
    schedule(path);
  };

  const watchers = watchRoots(serverRoot).map(({ path, directory }) => {
    const watcher = NodeFS.watch(path, { recursive: directory }, (_event, filename) =>
      onEvent(path, directory, filename === null ? null : String(filename)),
    );
    watcher.on("error", (error) => {
      process.stderr.write(`dev-watch: ${error.message}\n`);
      process.exit(1);
    });
    return watcher;
  });
  for (const { path } of watchRoots(serverRoot)) caches.set(path, snapshot(path, platform));

  const shutdown = (signal: NodeJS.Signals): void => {
    shuttingDown = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  start();
}

export function parseArgs(argv: ReadonlyArray<string>): {
  readonly serverRoot: string;
  readonly entry: string;
  readonly mode: WatchMode;
} {
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const mode = flag("--mode");
  if (mode !== undefined && mode !== "filtered" && mode !== "native") {
    throw new Error(`--mode must be "filtered" or "native", got "${mode}"`);
  }
  return {
    serverRoot: NodePath.resolve(flag("--server-root") ?? NodePath.join(import.meta.dirname, "..")),
    entry: flag("--entry") ?? DEFAULT_ENTRY,
    mode: mode ?? defaultWatchMode(HostProcess.Platform.defaultValue()),
  };
}

export function main(argv: ReadonlyArray<string>): void {
  const { serverRoot, entry, mode } = parseArgs(argv);
  if (mode === "native") superviseNative(serverRoot, entry);
  else superviseFiltered(serverRoot, entry, HostProcess.Platform.defaultValue());
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
