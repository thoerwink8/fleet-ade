#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - the watchdog is a tiny plain-node process that must stay alive after start-app is killed.
// Ends the process trees start-app started, by the pids it recorded at spawn; never by name.
// e2e ends start-app with TerminateProcess on Windows, so nothing in it can clean up: this runs
// beside it, remembers the trees while they are whole, and ends what is left once it is gone.
import * as NodeChildProcess from "node:child_process";

import { commandLineMatches, DEV_MARKER, planKill } from "../run-state.ts";

export interface Proc {
  readonly pid: number;
  readonly ppid: number;
  /** When it started: with the pid, tells a process from a later one that reused the pid. */
  readonly created: string;
  readonly commandLine?: string;
}

/** The recorded pids that still run a dev runner, and everything below them. pid -> created. */
export function trackTree(
  tracked: ReadonlyMap<number, string>,
  procs: ReadonlyArray<Proc>,
  roots: ReadonlyArray<number>,
): Map<number, string> {
  const next = new Map(tracked);
  const inTree = new Set<number>();
  for (const proc of procs) {
    const isRoot =
      roots.includes(proc.pid) &&
      proc.commandLine !== undefined &&
      commandLineMatches(proc.commandLine, DEV_MARKER);
    if (isRoot || (next.has(proc.pid) && next.get(proc.pid) === proc.created)) inTree.add(proc.pid);
  }
  // A process started after the last look hangs from one already known.
  for (let grew = true; grew;) {
    grew = false;
    for (const proc of procs) {
      // `inTree` holds only processes whose identity was checked, so a link to one is real.
      if (!inTree.has(proc.pid) && inTree.has(proc.ppid)) {
        inTree.add(proc.pid);
        grew = true;
      }
    }
  }
  for (const proc of procs) if (inTree.has(proc.pid)) next.set(proc.pid, proc.created);
  return next;
}

/** Tracked processes that still run, as the same process; those below another one are left to its `/T`. */
export function survivorRoots(
  tracked: ReadonlyMap<number, string>,
  procs: ReadonlyArray<Proc>,
): ReadonlyArray<number> {
  const alive = procs.filter((proc) => tracked.get(proc.pid) === proc.created);
  const pids = new Set(alive.map((proc) => proc.pid));
  return alive.filter((proc) => !pids.has(proc.ppid)).map((proc) => proc.pid);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function windowsSnapshot(withCommandLines: boolean): ReadonlyArray<Proc> {
  const columns = withCommandLines
    ? "ProcessId,ParentProcessId,CreationDate,CommandLine"
    : "ProcessId,ParentProcessId,CreationDate";
  const result = NodeChildProcess.spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process | Select-Object ${columns} | ConvertTo-Json -Compress`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
  );
  try {
    const rows: unknown = JSON.parse(result.stdout ?? "[]");
    return (Array.isArray(rows) ? rows : [rows]).map(
      (row: {
        ProcessId: number;
        ParentProcessId: number;
        CreationDate: string;
        CommandLine?: string | null;
      }) => ({
        pid: row.ProcessId,
        ppid: row.ParentProcessId,
        created: String(row.CreationDate),
        ...(row.CommandLine == null ? {} : { commandLine: row.CommandLine }),
      }),
    );
  } catch {
    return [];
  }
}

export function windowsKillTree(pid: number): void {
  const plan = planKill(pid, "win32");
  if (plan.kind !== "taskkill") return;
  NodeChildProcess.spawnSync(plan.command, [...plan.args], { stdio: "ignore", windowsHide: true });
}

export interface ReapDeps {
  readonly snapshot: (withCommandLines: boolean) => ReadonlyArray<Proc>;
  readonly kill: (pid: number) => void;
}

export const windowsReapDeps: ReapDeps = { snapshot: windowsSnapshot, kill: windowsKillTree };

/** Ends what `tracked` remembers that still runs. Returns the pids it ended the trees of. */
export function reap(tracked: ReadonlyMap<number, string>, deps: ReapDeps): ReadonlyArray<number> {
  const roots = survivorRoots(tracked, deps.snapshot(false));
  for (const pid of roots) deps.kill(pid);
  return roots;
}

/** Ends the trees of the recorded pids now, while they are still linked to their children. */
export function reapTrees(pids: ReadonlyArray<number>, deps: ReapDeps): ReadonlyArray<number> {
  return reap(trackTree(new Map(), deps.snapshot(true), pids), deps);
}

/** Starts the watchdog that ends `pids`' trees once `watchedPid` has gone. */
export function spawnReaper(input: {
  readonly node: string;
  readonly watchedPid: number;
  readonly pids: ReadonlyArray<number>;
}): void {
  const child = NodeChildProcess.spawn(
    input.node,
    [import.meta.filename, String(input.watchedPid), ...input.pids.map(String)],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
}

const POLL_MS = 1_000;

function watch(watchedPid: number, pids: ReadonlyArray<number>): void {
  let tracked = trackTree(new Map(), windowsReapDeps.snapshot(true), pids);
  const timer = setInterval(() => {
    if (isPidAlive(watchedPid)) {
      tracked = trackTree(tracked, windowsReapDeps.snapshot(false), pids);
      return;
    }
    clearInterval(timer);
    reap(tracked, windowsReapDeps);
  }, POLL_MS);
}

if (import.meta.main) {
  const [watched, ...pids] = process.argv.slice(2).map(Number);
  if (watched !== undefined && Number.isInteger(watched)) {
    watch(
      watched,
      pids.filter((pid) => Number.isInteger(pid) && pid > 0),
    );
  }
}
