// @effect-diagnostics nodeBuiltinImport:off - Runs synchronously in the process "exit" event, where nothing async completes.
import * as NodeFS from "node:fs";

// Matches the backend's quit budget: SIGTERM, 5 s grace, SIGKILL, 1 s wait.
const TERMINATE_GRACE_MS = 5_000;
const KILL_WAIT_MS = 1_000;
// A freshly forked child has no memory mappings until exec installs them, so its cmdline
// reads empty. Only this window is settled for; everything else classifies on first read.
const EXEC_SETTLE_MS = 100;

const readProc = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

// Chromium launches helpers from its own threads, so each thread's children file is read.
const childPids = (pid: number): ReadonlyArray<number> => {
  let tasks: ReadonlyArray<string>;
  try {
    tasks = NodeFS.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  return tasks.flatMap((task) =>
    (readProc(`/proc/${pid}/task/${task}/children`) ?? "")
      .split(" ")
      .filter((value) => value.trim() !== "")
      .map(Number),
  );
};

// A zombie has already released its memory mappings.
const isRunning = (pid: number): boolean => {
  const stat = readProc(`/proc/${pid}/stat`);
  if (stat === undefined) return false;
  const state = stat.charAt(stat.lastIndexOf(")") + 2);
  return state !== "Z" && state !== "X";
};

// A zygote rewrites its argv into one space-separated title. During exec a process briefly has
// no memory mappings, so its cmdline reads empty; a live child in that window is mid-exec and
// is given a bounded moment to finish before being classified.
const isZygote = (pid: number, readCmdline: (pid: number) => string): boolean => {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let value = readCmdline(pid);
  for (let waited = 0; value === "" && isRunning(pid) && waited < EXEC_SETTLE_MS; waited += 1) {
    Atomics.wait(tick, 0, 0, 1);
    value = readCmdline(pid);
  }
  return value.replaceAll("\0", " ").split(" ").includes("--type=zygote");
};

const signal = (pids: ReadonlyArray<number>, name: NodeJS.Signals) => {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {}
  }
};

const waitUntilStopped = (pids: ReadonlyArray<number>, maxMs: number): ReadonlyArray<number> => {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let running = pids.filter(isRunning);
  for (let waited = 0; waited < maxMs && running.length > 0; waited += 10) {
    Atomics.wait(tick, 0, 0, 10);
    running = running.filter(isRunning);
  }
  return running;
};

/**
 * Stops the main process's children while it is still alive. On an AppImage the image unmounts
 * as soon as main exits, so children left running then die with SIGBUS. Linux only (/proc).
 * Returns the pids that needed SIGKILL.
 */
export const stopChildProcessesBeforeExit = (pid: number): ReadonlyArray<number> => {
  const children = childPids(pid);
  signal(children, "SIGTERM");
  const survivors = waitUntilStopped(children, TERMINATE_GRACE_MS);
  signal(survivors, "SIGKILL");
  waitUntilStopped(survivors, KILL_WAIT_MS);
  return survivors;
};

/**
 * Chromium's zygotes exit only after main does, so on an AppImage they outlive the mount even on
 * an orderly quit. Kills them while main still holds the image mounted. Linux only (/proc).
 */
export const stopZygotesBeforeExit = (
  pid: number,
  readCmdline: (pid: number) => string = (child) => readProc(`/proc/${child}/cmdline`) ?? "",
): void => {
  const zygotes = childPids(pid).filter((child) => isZygote(child, readCmdline));
  signal(zygotes, "SIGKILL");
  waitUntilStopped(zygotes, KILL_WAIT_MS);
};
