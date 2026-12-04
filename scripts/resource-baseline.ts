// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off - the measurement driver is plain Node: it prints its report and waits on wall-clock scenarios.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime. */
/**
 * Measures the packaged desktop app's memory and CPU per process role across
 * five scenarios, plus one comparison read of another desktop app. Sampling
 * goes through the packaged resource monitor rooted at a driver process.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";

import { planKill } from "./run-state.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const DEFAULT_RUNS = 3;
const SAMPLE_INTERVAL_MS = 1_000;
const LONG_THREAD_TURNS = 100;
const LONG_THREAD_TITLE = "Baseline long thread";
const CONCURRENT_THREAD_COUNT = 3;
const REPLAY_PROVIDER = "devReplay";
const REPLAY_MODEL = "showcase";
/** Threads run in a workspace inside the home; the fixture project's /tmp root is POSIX-only. */
const WORKSPACE_DIR = "workspace";
const SERVER_START_TIMEOUT_MS = 180_000;
const TURN_TIMEOUT_MS = 180_000;

export const ROLES = [
  "main",
  "renderer",
  "gpu",
  "server",
  "provider",
  "resource-monitor",
  "other",
] as const;
export type Role = (typeof ROLES)[number];

export interface ProcessSample {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
  readonly command: string;
  readonly cpuTimeMs: number;
  readonly residentBytes: number;
}

export interface RoleReading {
  readonly role: Role;
  readonly processes: number;
  readonly residentBytes: number;
  readonly cpuSeconds: number;
}

export interface ScenarioResult {
  readonly scenario: string;
  readonly durationSeconds: number;
  readonly roles: ReadonlyArray<RoleReading>;
  /** Bytes appended to server.trace.ndjson and its rotated backups during the window. */
  readonly traceBytesWritten: number;
}

interface RunOptions {
  readonly appDir: string;
  readonly monitorPath: string;
  readonly comparison: string | undefined;
  readonly runs: number;
  readonly outPath: string | undefined;
  /** Measures only these scenarios, so a smoke run can check one of them. */
  readonly only: ReadonlyArray<string> | undefined;
  /** Builds the long thread with this many turns instead of 100. */
  readonly turns: number;
}

interface AppSession {
  readonly home: string;
  readonly driverPid: number;
  readonly mainPid: number;
  readonly serverPid: number;
  readonly stop: () => void;
}

interface Monitor {
  readonly sample: (
    rootPid: number,
    externalPids?: ReadonlyArray<number>,
  ) => Promise<ReadonlyArray<ProcessSample>>;
  readonly table: () => Promise<ReadonlyArray<{ pid: number; ppid: number; name: string }>>;
  readonly close: () => Promise<void>;
}

function fail(message: string): never {
  throw new Error(message);
}

export function parseArgs(argv: ReadonlyArray<string>): RunOptions {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      app: { type: "string" },
      monitor: { type: "string" },
      comparison: { type: "string" },
      runs: { type: "string" },
      out: { type: "string" },
      only: { type: "string" },
      turns: { type: "string" },
    },
  });
  const appDir = values.app;
  if (appDir === undefined) {
    fail(
      "Usage: resource-baseline.ts --app <win-unpacked dir> [--monitor <exe>] [--comparison <process name>] [--runs <n>] [--only <scenario,scenario>] [--turns <n>] [--out <file>]",
    );
  }
  const runs = values.runs === undefined ? DEFAULT_RUNS : Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1)
    fail(`--runs must be a positive integer, got ${values.runs}`);
  const turns = values.turns === undefined ? LONG_THREAD_TURNS : Number(values.turns);
  if (!Number.isInteger(turns) || turns < 1)
    fail(`--turns must be a positive integer, got ${values.turns}`);
  return {
    appDir: NodePath.resolve(appDir),
    monitorPath:
      values.monitor === undefined
        ? NodePath.join(
            NodePath.resolve(appDir),
            "resources",
            "resource-monitor",
            "t3-resource-monitor.exe",
          )
        : NodePath.resolve(values.monitor),
    comparison: values.comparison,
    runs,
    outPath: values.out === undefined ? undefined : NodePath.resolve(values.out),
    only: values.only
      ?.split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
    turns,
  };
}

/** The packaged app's executable: the one *.exe at the app root that is not an uninstaller. */
export function findExecutable(appDir: string): string {
  const matches = NodeFS.readdirSync(appDir).filter(
    (entry) => entry.toLowerCase().endsWith(".exe") && !entry.toLowerCase().includes("uninstall"),
  );
  const [only] = matches;
  if (matches.length !== 1 || only === undefined) {
    fail(
      `Expected exactly one app executable in ${appDir}, found ${matches.join(", ") || "none"}.`,
    );
  }
  return NodePath.join(appDir, only);
}

/**
 * The settings point the provider at the checkout's replay agent and switch
 * every real provider off. Threads run in a workspace inside the home because
 * the fixture project's /tmp workspace root is POSIX-only.
 */
export function seedHome(home: string, nodePath: string): void {
  const userdata = NodePath.join(home, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(userdata, "statev2.sqlite"));
  const agentDir = NodePath.join(REPO_ROOT, "apps/server/scripts");
  const agentPath = NodePath.join(agentDir, "dev-replay-agent.ts");
  const realProviders = [
    "codex",
    "claudeAgent",
    "cursor",
    "grok",
    "muse",
    "pi",
    "opencode",
    "antigravity",
  ];
  const settings = {
    defaultModelSelection: { instanceId: REPLAY_PROVIDER, model: REPLAY_MODEL },
    providerInstances: {
      [REPLAY_PROVIDER]: {
        driver: "acpRegistry",
        displayName: "Replay (dev)",
        enabled: true,
        config: { source: "local", commandPath: nodePath, commandArgs: [agentPath] },
      },
      ...Object.fromEntries(realProviders.map((driver) => [driver, { driver, enabled: false }])),
    },
  };
  NodeFS.writeFileSync(
    NodePath.join(userdata, "settings.json"),
    `${JSON.stringify(settings, null, 2)}\n`,
  );
}

function spawnHidden(
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
): NodeChildProcess.ChildProcess {
  return NodeChildProcess.spawn(command, args, { windowsHide: true, ...options });
}

/** Ends one process tree this script started. Anything else keeps running. */
export function killTree(pid: number): void {
  const plan = planKill(pid, process.platform);
  if (plan.kind === "taskkill") {
    NodeChildProcess.spawnSync(plan.command, [...plan.args], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-plan.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function waitForExit(child: NodeChildProcess.ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    resolve();
  }, timeoutMs);
  child.once("exit", () => {
    clearTimeout(timer);
    resolve();
  });
  return promise;
}

interface MonitorEvent {
  readonly type?: string;
  readonly requestId?: string;
  readonly processes?: ReadonlyArray<ProcessSample>;
}

/**
 * One monitor process for the whole measurement. Each sample reconfigures its
 * root, and `sampleNow` returns the tree the monitor retained.
 */
export function openMonitor(monitorPath: string): Monitor {
  const child = spawnHidden(monitorPath, [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  const queue: string[] = [];
  let notify: (() => void) | undefined;
  lines.on("line", (line) => {
    queue.push(line);
    notify?.();
  });
  const nextLine = (): Promise<string> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const timer = setTimeout(
      () => reject(new Error("resource monitor sent nothing for 15s")),
      15_000,
    );
    notify = () => {
      clearTimeout(timer);
      notify = undefined;
      resolve(queue.shift() ?? fail("resource monitor queue was empty after a line"));
    };
    return promise;
  };
  const send = (command: Record<string, unknown>): void => {
    child.stdin?.write(`${JSON.stringify({ version: 3, ...command })}\n`);
  };
  const ready = nextLine().then((line) => {
    const hello = JSON.parse(line) as { type?: string };
    if (hello.type !== "hello") fail(`resource monitor did not say hello: ${line}`);
  });
  let requestCounter = 0;
  const answered = async (command: Record<string, unknown>): Promise<MonitorEvent> => {
    await ready;
    const requestId = `baseline-${requestCounter++}`;
    send({ ...command, requestId });
    for (;;) {
      const event = JSON.parse(await nextLine()) as MonitorEvent;
      if (event.requestId === requestId) return event;
    }
  };
  return {
    sample: async (
      rootPid: number,
      externalPids: ReadonlyArray<number> = [],
    ): Promise<ReadonlyArray<ProcessSample>> => {
      await ready;
      // configure answers nothing; the snapshot that follows carries the request id.
      send({
        type: "configure",
        rootPid,
        sampleIntervalMs: 0,
        externalProcesses: externalPids.map((pid) => ({ pid })),
      });
      const snapshot = await answered({ type: "sampleNow" });
      return snapshot.processes ?? [];
    },
    table: async () => {
      const event = await answered({ type: "processTable" });
      return (event.processes ?? []) as ReadonlyArray<{ pid: number; ppid: number; name: string }>;
    },
    close: async () => {
      send({ type: "shutdown" });
      await waitForExit(child, 5_000);
    },
  };
}

const GPU_FLAGS = ["--type=gpu-process"];
const RENDERER_FLAGS = ["--type=renderer"];

/**
 * Which measured role one process plays. The server is the one process whose
 * command runs the packaged server entry; everything it spawned is a provider
 * subprocess. Electron's own utility processes stay in `other`.
 */
export function classifyRole(
  command: string,
  identity: {
    readonly mainPid: number;
    readonly serverPid: number;
    readonly pid: number;
    readonly ppid: number;
  },
  serverDescendants: ReadonlySet<number>,
): Role {
  if (identity.pid === identity.mainPid) return "main";
  if (GPU_FLAGS.some((flag) => command.includes(flag))) return "gpu";
  if (RENDERER_FLAGS.some((flag) => command.includes(flag))) return "renderer";
  // The runtime record's pid can name a helper rather than the server process
  // itself, so fall back to the command that runs the packaged server entry.
  if (identity.pid === identity.serverPid || command.includes("server.asar")) return "server";
  if (serverDescendants.has(identity.pid)) return "provider";
  if (command.includes("t3-resource-monitor")) return "resource-monitor";
  return "other";
}

interface TimedSample {
  readonly atMs: number;
  readonly processes: ReadonlyArray<ProcessSample>;
}

/**
 * Memory is the median per-process resident set over the window, summed per
 * role. CPU seconds are the counter growth of processes present at both ends
 * of a sample pair; a process that exits mid-window keeps the growth it showed
 * on its last sample, because the counters reset when its PID is reused.
 */
export function summarize(
  samples: ReadonlyArray<TimedSample>,
  identity: { readonly mainPid: number; readonly serverPid: number },
): { readonly durationSeconds: number; readonly roles: ReadonlyArray<RoleReading> } {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) fail("summarize needs at least one sample");
  const durationSeconds = (last.atMs - first.atMs) / 1_000;

  const parentOf = new Map<number, number>();
  for (const sample of samples) {
    for (const process of sample.processes) parentOf.set(process.pid, process.ppid);
  }
  const serverDescendants = new Set<number>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of parentOf) {
      if (
        (ppid === identity.serverPid || serverDescendants.has(ppid)) &&
        !serverDescendants.has(pid)
      ) {
        serverDescendants.add(pid);
        grew = true;
      }
    }
  }

  const cpuByPid = new Map<number, number>();
  let previous = first;
  for (const sample of samples.slice(1)) {
    const earlier = new Map(previous.processes.map((process) => [process.pid, process.cpuTimeMs]));
    for (const process of sample.processes) {
      const before = earlier.get(process.pid);
      if (before === undefined) continue;
      cpuByPid.set(
        process.pid,
        (cpuByPid.get(process.pid) ?? 0) + Math.max(0, process.cpuTimeMs - before),
      );
    }
    previous = sample;
  }

  const residentByPid = new Map<number, number[]>();
  const commandOf = new Map<number, ProcessSample>();
  for (const sample of samples) {
    for (const process of sample.processes) {
      const series = residentByPid.get(process.pid);
      if (series === undefined) residentByPid.set(process.pid, [process.residentBytes]);
      else series.push(process.residentBytes);
      commandOf.set(process.pid, process);
    }
  }

  const totals = new Map<Role, { processes: number; residentBytes: number; cpuMs: number }>();
  for (const role of ROLES) totals.set(role, { processes: 0, residentBytes: 0, cpuMs: 0 });
  for (const [pid, series] of residentByPid) {
    const process = commandOf.get(pid) ?? fail(`missing sample for pid ${pid}`);
    const role = classifyRole(
      process.command,
      { mainPid: identity.mainPid, serverPid: identity.serverPid, pid, ppid: process.ppid },
      serverDescendants,
    );
    const bucket = totals.get(role) ?? fail(`missing role bucket ${role}`);
    const sorted = [...series].sort((a, b) => a - b);
    bucket.processes += 1;
    bucket.residentBytes += sorted[Math.floor(sorted.length / 2)] ?? 0;
    bucket.cpuMs += cpuByPid.get(pid) ?? 0;
  }

  return {
    durationSeconds,
    roles: ROLES.flatMap((role) => {
      const bucket = totals.get(role) ?? fail(`missing role bucket ${role}`);
      if (bucket.processes === 0) return [];
      return [
        {
          role,
          processes: bucket.processes,
          residentBytes: bucket.residentBytes,
          cpuSeconds: bucket.cpuMs / 1_000,
        },
      ];
    }),
  };
}

/** Median per role across runs. A role missing from a run counts as absent, not zero. */
export function medianOf(runs: ReadonlyArray<ScenarioResult>): ScenarioResult {
  const [first] = runs;
  if (first === undefined) fail("medianOf needs at least one run");
  const pick = (values: ReadonlyArray<number>) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  const roles = ROLES.flatMap((role) => {
    const present = runs
      .map((run) => run.roles.find((reading) => reading.role === role))
      .filter((reading): reading is RoleReading => reading !== undefined);
    if (present.length === 0) return [];
    return [
      {
        role,
        processes: pick(present.map((reading) => reading.processes)),
        residentBytes: pick(present.map((reading) => reading.residentBytes)),
        cpuSeconds: pick(present.map((reading) => reading.cpuSeconds)),
      },
    ];
  });
  return {
    scenario: first.scenario,
    durationSeconds: pick(runs.map((run) => run.durationSeconds)),
    roles,
    traceBytesWritten: pick(runs.map((run) => run.traceBytesWritten)),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TRACE_FILE_NAME = "server.trace.ndjson";

/** Total size of the server's trace file and its rotated backups in one home. */
function traceFileBytes(home: string): number {
  const logsDir = NodePath.join(home, "userdata", "logs");
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(logsDir);
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry !== TRACE_FILE_NAME && !entry.startsWith(`${TRACE_FILE_NAME}.`)) continue;
    try {
      total += NodeFS.statSync(NodePath.join(logsDir, entry)).size;
    } catch {
      // Rotation renames fast; a file gone mid-scan is counted on the next read.
    }
  }
  return total;
}

/** Samples once a second until the window has elapsed. */
async function sampleWindow(
  monitor: Monitor,
  session: AppSession,
  durationMs: number,
): Promise<Omit<ScenarioResult, "scenario">> {
  const samples: TimedSample[] = [];
  const traceBytesAtStart = traceFileBytes(session.home);
  const startedAt = Date.now();
  for (;;) {
    const atMs = Date.now();
    samples.push({ atMs, processes: await monitor.sample(session.driverPid) });
    if (atMs - startedAt >= durationMs) break;
    await sleep(Math.max(0, SAMPLE_INTERVAL_MS - (Date.now() - atMs)));
  }
  // One batch window so records buffered at the last sample have landed on disk.
  await sleep(1_500);
  return {
    ...summarize(samples, { mainPid: session.mainPid, serverPid: session.serverPid }),
    traceBytesWritten: traceFileBytes(session.home) - traceBytesAtStart,
  };
}

/**
 * Runs the packaged server's CLI against the measurement home. The CLI locates
 * the running server through its runtime record and signs in on its own. Its
 * process-identity check can miss a server that just booted, so a miss is
 * retried a few times before it counts.
 */
async function cli(
  home: string,
  args: ReadonlyArray<string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await cliOnce(home, args);
    if (result.code === 0 || attempt === 4 || !result.stderr.includes("No running")) {
      return result;
    }
    await sleep(2_000);
  }
}

function cliOnce(
  home: string,
  args: ReadonlyArray<string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const entry = NodePath.join(REPO_ROOT, "apps/server/src/bin.ts");
  const { promise, resolve } = Promise.withResolvers<{
    code: number;
    stdout: string;
    stderr: string;
  }>();
  const child = spawnHidden(process.execPath, ["--experimental-strip-types", entry, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, T3CODE_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), TURN_TIMEOUT_MS);
  child.once("exit", (code) => {
    clearTimeout(timer);
    resolve({ code: code ?? 1, stdout, stderr });
  });
  return promise;
}

function cliJson<T>(home: string, args: ReadonlyArray<string>): Promise<T> {
  return cli(home, [...args, "--json"]).then((result) => {
    if (result.code !== 0) {
      fail(
        `t3 ${args.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    return JSON.parse(line) as T;
  });
}

/** The packaged server's PID, from the runtime record it writes at startup. */
function serverPidOf(home: string): number | undefined {
  try {
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, "userdata", "server-runtime.json"), "utf8"),
    ) as { pid?: number };
    return typeof record.pid === "number" ? record.pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Starts the packaged app against `home` and resolves once its server has
 * written a runtime record. The app's main process is a child of a driver, so
 * the monitor rooted at the driver sees the whole app and nothing else.
 */
async function startApp(options: RunOptions, home: string): Promise<AppSession> {
  const executable = findExecutable(options.appDir);
  const driver = spawnHidden(process.execPath, ["--input-type=module", "-e", DRIVER_SOURCE], {
    cwd: options.appDir,
    env: {
      ...process.env,
      BASELINE_EXECUTABLE: executable,
      BASELINE_APP_DIR: options.appDir,
      BASELINE_HOME: home,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const driverPid = driver.pid ?? fail("the app driver has no pid");
  const {
    promise: mainPidReady,
    resolve: resolveMainPid,
    reject: rejectMainPid,
  } = Promise.withResolvers<number>();
  let buffer = "";
  let driverStderr = "";
  driver.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
    driverStderr += chunk.toString("utf8");
  });
  const reportTimer = setTimeout(
    () => rejectMainPid(new Error(`the app driver never reported its child pid\n${driverStderr}`)),
    30_000,
  );
  driver.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const match = /"mainPid":(\d+)/.exec(buffer);
    if (match?.[1] !== undefined) {
      clearTimeout(reportTimer);
      resolveMainPid(Number(match[1]));
    }
  });
  driver.once("exit", (code) => {
    clearTimeout(reportTimer);
    rejectMainPid(
      new Error(`the app driver exited (${code}) before the app was up\n${driverStderr}`),
    );
  });
  const stop = () => killTree(driverPid);
  let mainPid = 0;
  try {
    mainPid = await mainPidReady;
  } catch (error) {
    stop();
    throw error;
  }

  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  let serverPid: number | undefined;
  let driverExit: number | null = null;
  driver.once("exit", (code) => {
    driverExit = code;
  });
  while (serverPid === undefined) {
    if (driverExit !== null) {
      stop();
      fail(`the app died before its server came up; driver exit ${driverExit}\n${driverStderr}`);
    }
    if (Date.now() > deadline) {
      stop();
      fail("the packaged server wrote no runtime record within 180s");
    }
    serverPid = serverPidOf(home);
    if (serverPid === undefined) await sleep(500);
  }
  return { home, driverPid, mainPid, serverPid, stop };
}

/**
 * Runs inside the driver. Starts the packaged app as the production build it
 * is (no dev server hooks), then prints the app's pid as one JSON line.
 */
const DRIVER_SOURCE = `
import * as childProcess from "node:child_process";
// Agent shells inherit ELECTRON_RUN_AS_NODE from the desktop backend that
// spawned them; it turns the app binary into plain node. Strip it.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.T3CODE_HOME = process.env.BASELINE_HOME;
env.T3CODE_TELEMETRY_ENABLED = "false";
env.T3CODE_NO_BROWSER = "1";
const child = childProcess.spawn(process.env.BASELINE_EXECUTABLE, [], {
  cwd: process.env.BASELINE_APP_DIR,
  windowsHide: true,
  stdio: "ignore",
  env,
});
const say = (text) => process.stderr.write(text + "\\n");
child.on("error", (error) => {
  say("app spawn failed: " + error.message);
  process.exit(1);
});
say("spawned pid " + child.pid);
process.stdout.write(JSON.stringify({ mainPid: child.pid }) + "\\n");
const watch = setInterval(() => {
  try {
    process.kill(child.pid, 0);
  } catch {
    say("app process is gone");
    clearInterval(watch);
  }
}, 1000);
child.on("exit", (code, signal) => {
  say("app exited code=" + code + " signal=" + signal);
  process.exit(code ?? 0);
});
`;

interface ThreadLaunchJson {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: string;
}

/** One replay turn, waited out through the CLI. A failed turn exits nonzero. */
async function runTurn(home: string, threadId: string, message: string): Promise<void> {
  const result = await cliJson<{ status: string }>(home, [
    "thread",
    "send",
    threadId,
    message,
    "--wait",
    "--base-dir",
    home,
  ]);
  if (result.status !== "completed") fail(`turn on ${threadId} ended ${result.status}`);
}

/**
 * Adds the measurement workspace as a project. The home is shared across
 * sessions, so the id is cached; `project add` errors when the workspace is
 * already a project.
 */
let projectIdCache: string | undefined;

async function projectId(home: string): Promise<string> {
  if (projectIdCache !== undefined) return projectIdCache;
  const workspace = NodePath.join(home, WORKSPACE_DIR);
  NodeFS.mkdirSync(workspace, { recursive: true });
  const added = await cli(home, ["project", "add", workspace, "--base-dir", home]);
  const match = /^Added project (\S+)/m.exec(added.stdout);
  if (added.code !== 0 || match?.[1] === undefined) {
    fail(`adding the workspace project failed: ${added.stdout.trim()} ${added.stderr.trim()}`);
  }
  projectIdCache = match[1];
  return projectIdCache;
}

/** Creates a thread with one first turn and waits for that turn. */
async function startThread(home: string, title: string, message: string): Promise<string> {
  const result = await cliJson<ThreadLaunchJson>(home, [
    "thread",
    "start",
    await projectId(home),
    message,
    "--title",
    title,
    "--provider",
    REPLAY_PROVIDER,
    "--model",
    REPLAY_MODEL,
    "--wait",
    "--base-dir",
    home,
  ]);
  if (result.status !== "completed") fail(`starting ${title} ended ${result.status}`);
  return result.threadId;
}

/**
 * Builds the long thread once, in the shared home, so the measured runs open
 * the same history instead of each regenerating it.
 */
async function buildLongThread(options: RunOptions, home: string): Promise<string> {
  console.log(`preparing a ${options.turns}-turn thread`);
  const session = await startApp(options, home);
  try {
    const threadId = await startThread(home, LONG_THREAD_TITLE, "baseline turn 1");
    for (let turn = 2; turn <= options.turns; turn += 1) {
      await runTurn(home, threadId, `baseline turn ${turn}`);
      if (turn % 10 === 0) console.log(`  prepared ${turn}/${options.turns} turns`);
    }
    return threadId;
  } finally {
    session.stop();
  }
}

interface ScenarioContext {
  readonly longThreadId: string;
}

interface Scenario {
  readonly name: string;
  readonly needsLongThread: boolean;
  readonly run: (
    session: AppSession,
    monitor: Monitor,
    context: ScenarioContext,
  ) => Promise<ScenarioResult>;
}

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    name: "idle-2min",
    needsLongThread: false,
    run: async (session, monitor) => ({
      ...(await sampleWindow(monitor, session, 120_000)),
      scenario: "idle-2min",
    }),
  },
  {
    name: "long-thread",
    needsLongThread: true,
    run: async (session, monitor, context) => {
      // Reading the thread pulls its whole history through the server.
      const read = await cli(session.home, [
        "thread",
        "show",
        context.longThreadId,
        "--messages",
        "100",
        "--base-dir",
        session.home,
      ]);
      if (read.code !== 0) fail(`reading the long thread failed: ${read.stderr.trim()}`);
      return { ...(await sampleWindow(monitor, session, 30_000)), scenario: "long-thread" };
    },
  },
  {
    name: "streaming",
    needsLongThread: false,
    run: async (session, monitor) => {
      const turn = startThread(session.home, "Baseline streaming", "baseline streaming turn");
      const window = await sampleWindow(monitor, session, 20_000);
      await turn;
      return { ...window, scenario: "streaming" };
    },
  },
  {
    name: "three-threads",
    needsLongThread: false,
    run: async (session, monitor) => {
      const turns = Promise.all(
        Array.from({ length: CONCURRENT_THREAD_COUNT }, (_, index) =>
          startThread(session.home, `Baseline concurrent ${index + 1}`, "baseline concurrent turn"),
        ),
      );
      const window = await sampleWindow(monitor, session, 30_000);
      await turns;
      return { ...window, scenario: "three-threads" };
    },
  },
  {
    name: "idle-10min",
    needsLongThread: false,
    run: async (session, monitor) => ({
      ...(await sampleWindow(monitor, session, 600_000)),
      scenario: "idle-10min",
    }),
  },
];

function mib(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

export function renderReport(input: {
  readonly commit: string;
  readonly appDir: string;
  readonly runs: number;
  readonly scenarios: ReadonlyArray<ScenarioResult>;
  readonly comparison: { readonly name: string; readonly reading: RoleReading } | undefined;
}): string {
  const lines = [
    `# Resource baseline`,
    ``,
    `Commit ${input.commit}, app ${input.appDir}, ${input.runs} runs per scenario, median shown.`,
    ``,
    `| scenario | role | processes | resident MiB | cpu seconds |`,
    `| --- | --- | ---: | ---: | ---: |`,
  ];
  for (const scenario of input.scenarios) {
    for (const role of scenario.roles) {
      lines.push(
        `| ${scenario.scenario} | ${role.role} | ${role.processes} | ${mib(role.residentBytes)} | ${role.cpuSeconds.toFixed(2)} |`,
      );
    }
  }
  if (input.comparison !== undefined) {
    const reading = input.comparison.reading;
    lines.push(
      `| comparison:${input.comparison.name} | all | ${reading.processes} | ${mib(reading.residentBytes)} | ${reading.cpuSeconds.toFixed(2)} |`,
    );
  }
  if (input.scenarios.length > 0) {
    lines.push(``, `Trace file bytes written inside the measured window:`, ``);
    lines.push(`| scenario | bytes written |`, `| --- | ---: |`);
    for (const scenario of input.scenarios) {
      lines.push(`| ${scenario.scenario} | ${scenario.traceBytesWritten} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * One read of another desktop app, taken with the same monitor over two
 * minutes. Matched by process name; the app's settings are never touched and
 * nothing signs in to it.
 */
async function measureComparison(
  monitor: Monitor,
  processName: string,
): Promise<{ readonly name: string; readonly reading: RoleReading }> {
  const table = await monitor.table();
  const wanted = processName.toLowerCase();
  const roots = table.filter((entry) => entry.name.toLowerCase() === wanted);
  if (roots.length === 0) fail(`no running process is named ${processName}`);
  const root = roots[0] ?? fail(`no running process is named ${processName}`);
  const extraPids = roots.slice(1).map((entry) => entry.pid);
  const samples: TimedSample[] = [];
  const startedAt = Date.now();
  for (;;) {
    const atMs = Date.now();
    samples.push({ atMs, processes: await monitor.sample(root.pid, extraPids) });
    if (atMs - startedAt >= 120_000) break;
    await sleep(SAMPLE_INTERVAL_MS);
  }
  const summary = summarize(samples, { mainPid: root.pid, serverPid: -1 });
  const reading = summary.roles.reduce<RoleReading>(
    (total, role) => ({
      role: "other",
      processes: total.processes + role.processes,
      residentBytes: total.residentBytes + role.residentBytes,
      cpuSeconds: total.cpuSeconds + role.cpuSeconds,
    }),
    { role: "other", processes: 0, residentBytes: 0, cpuSeconds: 0 },
  );
  return { name: processName, reading };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  for (const [label, file] of [
    ["app", options.appDir],
    ["monitor", options.monitorPath],
    ["fixture", FIXTURE_DB],
  ] as const) {
    if (!NodeFS.existsSync(file)) fail(`${label} not found: ${file}`);
  }
  const scenarios = SCENARIOS.filter(
    (scenario) => options.only === undefined || options.only.includes(scenario.name),
  );
  if (scenarios.length === 0) fail(`no scenario matches --only ${options.only?.join(",")}`);
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-resource-baseline-"));
  console.log(`home ${home}`);
  const monitor = openMonitor(options.monitorPath);
  try {
    seedHome(home, process.execPath);
    const longThreadId = scenarios.some((scenario) => scenario.needsLongThread)
      ? await buildLongThread(options, home)
      : "";
    const results: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      const runs: ScenarioResult[] = [];
      for (let run = 1; run <= options.runs; run += 1) {
        console.log(`${scenario.name} run ${run}/${options.runs}`);
        const session = await startApp(options, home);
        try {
          runs.push(await scenario.run(session, monitor, { longThreadId }));
        } catch (error) {
          console.error(
            `${scenario.name} run ${run} failed: ${error instanceof Error ? error.message : error}`,
          );
        } finally {
          session.stop();
        }
      }
      if (runs.length === 0) {
        console.error(`${scenario.name} produced no reading`);
        continue;
      }
      const median = medianOf(runs);
      results.push(median);
      console.log(
        renderReport({
          commit: "",
          appDir: options.appDir,
          runs: options.runs,
          scenarios: [median],
          comparison: undefined,
        }),
      );
    }
    const comparison =
      options.comparison === undefined
        ? undefined
        : await measureComparison(monitor, options.comparison);
    const commit = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const report = renderReport({
      commit,
      appDir: options.appDir,
      runs: options.runs,
      scenarios: results,
      comparison,
    });
    console.log(report);
    if (options.outPath !== undefined) NodeFS.writeFileSync(options.outPath, report);
  } finally {
    await monitor.close();
    NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exitCode = 1;
  });
}
