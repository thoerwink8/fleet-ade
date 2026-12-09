import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildEnvironmentCaptureCommand,
  extractEnvironmentValues,
  listLoginShellCandidates,
  mergePathEntries,
  mergePathValues,
  WindowsShellEnvironment,
  readEnvironmentFromLoginShell,
  readPathFromLaunchctl,
  resolveKnownWindowsCliDirs,
  resolveWindowsEnvironment,
  setWindowsPath,
} from "@t3tools/shared/shell";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the shared login shell probe runs synchronously through execFileSync.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

function logPathHydrationWarning(message: string, error?: unknown): void {
  process.stderr.write(
    `[server] ${message} ${error instanceof Error ? error.message : (error ?? "")}\n`,
  );
}

// __MISE_DIFF is mise's record of the PATH entries it added. It must travel
// with the shell's PATH, or `mise x` can rebuild PATH behind a same-named
// wrapper (`exec mise x claude -- claude`) that then re-runs itself forever.
const LOGIN_SHELL_ENV_NAMES = ["PATH", "__MISE_DIFF", "JAVA_HOME"] as const;
const LOGIN_SHELL_TIMEOUT = Duration.seconds(5);
const SLOW_LOGIN_SHELL_TIMEOUT_MS = 20_000;

function readSlowLoginShellEnvironment(shell: string): Partial<Record<string, string>> {
  return readEnvironmentFromLoginShell(shell, LOGIN_SHELL_ENV_NAMES, (file, args, options) =>
    NodeChildProcess.execFileSync(file, args, {
      ...options,
      timeout: SLOW_LOGIN_SHELL_TIMEOUT_MS,
    }),
  );
}

function applyLoginShellEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  shellEnvironment: Partial<Record<string, string>>,
  fallbackPath?: string,
): void {
  const shellPath = shellEnvironment.PATH;
  const mergedPath = mergePathEntries(shellPath ?? fallbackPath, env.PATH, platform);
  if (mergedPath) {
    env.PATH = mergedPath;
  }
  if (shellPath && shellEnvironment.__MISE_DIFF) {
    env.__MISE_DIFF = shellEnvironment.__MISE_DIFF;
  }
  // Android SDK tools are Java programs. A keg-only JDK (Homebrew's openjdk)
  // is only reachable through the JAVA_HOME the shell profile sets.
  if (!env.JAVA_HOME && shellEnvironment.JAVA_HOME) {
    env.JAVA_HOME = shellEnvironment.JAVA_HOME;
  }
}

function hydratePosixPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  let shellEnvironment: Partial<Record<string, string>> = {};
  let waitedForSlowShell = false;
  for (const shell of listLoginShellCandidates(platform, env.SHELL)) {
    try {
      shellEnvironment = readEnvironmentFromLoginShell(shell, LOGIN_SHELL_ENV_NAMES);
    } catch (error) {
      logPathHydrationWarning(`Failed to read PATH from login shell ${shell}.`, error);
      // A profile can be slow only while the machine boots. Wait for it once,
      // here: providers copy this env when they are built, so a later read
      // would never reach them.
      if (!waitedForSlowShell && (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT") {
        waitedForSlowShell = true;
        try {
          shellEnvironment = readSlowLoginShellEnvironment(shell);
        } catch (retryError) {
          logPathHydrationWarning(
            `Failed to read PATH from slow login shell ${shell}.`,
            retryError,
          );
        }
      }
    }

    if (shellEnvironment.PATH) break;
  }

  const launchctlPath =
    platform === "darwin" && !shellEnvironment.PATH ? readPathFromLaunchctl() : undefined;
  applyLoginShellEnvironment(env, platform, shellEnvironment, launchctlPath);
}

export function hydratePosixHome(
  env: NodeJS.ProcessEnv,
  resolveHomeDir = () => NodeOS.userInfo().homedir,
): void {
  if ((env.HOME?.trim() ?? "").length > 0) return;

  const homeDir = resolveHomeDir();
  if (homeDir.length > 0) {
    env.HOME = homeDir;
  }
}

/**
 * Resolves when the background Windows PATH read has finished, with whether it changed PATH.
 * The default is "nothing pending". ProviderHostPathRebuild awaits it: drivers copy the
 * environment when built, so instances built before PATH grew are rebuilt once this says it grew.
 */
export const HostPathSettled = Context.Reference<Effect.Effect<boolean>>(
  "t3/os-jank/HostPathSettled",
  {
    defaultValue: () => Effect.succeed(false),
  },
);

const readWindowsPath = (env: NodeJS.ProcessEnv) => env.PATH ?? env.Path ?? env.path;

// Without a desktop handoff, Windows reads the registry PATH (PowerShell, ~480 ms) in the
// background and completes `settled` with whether PATH grew. Meanwhile children see the launch
// PATH plus the known CLI folders; they can miss a registry folder added after the launching
// shell began, or a node only the user's profile provides.
export const fixPath = Effect.fn("fixPath")(function* (options?: {
  readonly shellEnvironmentPrepared?: boolean | undefined;
  readonly settled?: Deferred.Deferred<boolean> | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const settled = options?.settled;

  if (platform === "win32") {
    // Desktop already populated the child env; repeating PowerShell probes costs seconds.
    if (options?.shellEnvironmentPrepared === true) {
      if (settled) yield* Deferred.succeed(settled, false);
      return;
    }
    const launchPath = readWindowsPath(env);
    const knownPath = mergePathValues(
      launchPath,
      resolveKnownWindowsCliDirs(env).join(";"),
      "win32",
    );
    if (knownPath && knownPath !== launchPath) setWindowsPath(env, knownPath);

    const hydrate = Effect.gen(function* () {
      const before = readWindowsPath(env);
      const repairedEnvironment = yield* resolveWindowsEnvironment(env).pipe(
        Effect.catchDefect((defect) =>
          Effect.sync(() => {
            logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
            return {} as Partial<NodeJS.ProcessEnv>;
          }),
        ),
      );
      for (const [key, value] of Object.entries(repairedEnvironment)) {
        if (value === undefined) continue;
        if (key === "PATH") {
          setWindowsPath(env, value);
        } else {
          env[key] = value;
        }
      }
      return readWindowsPath(env) !== before;
    });
    yield* hydrate.pipe(
      Effect.onExit((exit) =>
        settled
          ? Deferred.succeed(settled, Exit.isSuccess(exit) ? exit.value : false)
          : Effect.void,
      ),
      Effect.forkDetach,
    );
    return;
  }

  if (settled) yield* Deferred.succeed(settled, false);
  if (platform !== "darwin" && platform !== "linux") return;

  yield* Effect.sync(() => hydratePosixHome(env)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate HOME from the user account.", defect);
      }),
    ),
  );
  if (options?.shellEnvironmentPrepared === true) return;
  yield* Effect.sync(() => hydratePosixPath(env, platform)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
      }),
    ),
  );
});

const readLoginShellOutput = Effect.fn("readLoginShellOutput")(
  function* (shell: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        shell,
        ["-ilc", buildEnvironmentCaptureCommand(shell, LOGIN_SHELL_ENV_NAMES)],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          // A profile that traps SIGTERM would otherwise hold the scope open
          // past the timeout while cleanup waits for the exit.
          forceKillAfter: "1 second",
        },
      ),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
      { concurrency: 2 },
    );
    if (exitCode === 0) return stdout;
    yield* Effect.logWarning(
      `Login shell ${shell} exited with code ${exitCode} while reading PATH.`,
    );
    return "";
  },
  Effect.scoped,
  Effect.timeoutOption(LOGIN_SHELL_TIMEOUT),
);

// Runs even when the desktop prepared the environment: that capture was taken
// once at launch. Only the user's own shell counts; a fallback shell's PATH is
// not their environment. Failure leaves PATH alone.
export const refreshPathFromLoginShell = Effect.fn("refreshPathFromLoginShell")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin" && platform !== "linux") return;
  const env = yield* HostProcess.Environment;
  const [shell] = listLoginShellCandidates(platform, env.SHELL);
  if (!shell) return;

  const output = yield* readLoginShellOutput(shell).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`Failed to read PATH from login shell ${shell}.`, cause).pipe(
        Effect.as(Option.some("")),
      ),
    ),
  );
  if (Option.isNone(output)) {
    yield* Effect.logWarning(
      `Timed out reading PATH from login shell ${shell} after ${Duration.format(LOGIN_SHELL_TIMEOUT)}; PATH is unchanged.`,
    );
    return;
  }
  const shellEnvironment = extractEnvironmentValues(output.value, LOGIN_SHELL_ENV_NAMES);
  if (shellEnvironment.PATH) {
    applyLoginShellEnvironment(env, platform, shellEnvironment);
  } else {
    yield* Effect.logWarning(`Login shell ${shell} printed no PATH; PATH is unchanged.`);
  }
});

// Installers write PATH to the registry, which the server's launch-time PATH never sees again.
// Returns whether PATH gained a directory.
export const refreshWindowsPath = Effect.fn("refreshWindowsPath")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const env = yield* HostProcess.Environment;
  const readEnvironment = yield* WindowsShellEnvironment;
  const { PATH: registryPath } = yield* readEnvironment(["PATH"], { loadProfile: false });
  const currentPath = env.PATH ?? env.Path ?? env.path;
  const mergedPath = mergePathValues(currentPath, registryPath, "win32");
  if (!mergedPath || mergedPath === currentPath) return false;
  setWindowsPath(env, mergedPath);
  return true;
});

export const expandHomePath = Effect.fn(function* (input: string) {
  const { join } = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(home, input.slice(2));
  }
  return input;
});

export type BaseDirSource = "explicit" | "worktree" | "environment" | "fallback" | "default";

/**
 * Every command picks its data directory here: explicit (`--base-dir`, or `T3CODE_HOME`
 * marked by `T3CODE_HOME_EXPLICIT=1`), linked worktree `.t3`, `T3CODE_HOME`, `fallback`, `~/.t3`.
 * A worktree must outrank `T3CODE_HOME` so its migrations never touch live data.
 */
export const resolveBaseDirSelection = Effect.fn(function* (
  explicit: string | undefined,
  fallback?: string | undefined,
) {
  const { join, resolve } = yield* Path.Path;
  const configured = (raw: string) =>
    expandHomePath(raw.trim()).pipe(Effect.map((p) => resolve(p)));
  const present = (raw: string | undefined) => (raw && raw.trim().length > 0 ? raw : undefined);
  const envHome = present(
    Option.getOrUndefined(yield* Config.String("T3CODE_HOME").pipe(Config.option)),
  );
  const envHomeIsExplicit =
    Option.getOrUndefined(yield* Config.String("T3CODE_HOME_EXPLICIT").pipe(Config.option)) === "1";

  const explicitRaw = present(explicit) ?? (envHomeIsExplicit ? envHome : undefined);
  if (explicitRaw !== undefined) {
    return { baseDir: yield* configured(explicitRaw), source: "explicit" as BaseDirSource };
  }
  const worktreeHome = yield* resolveWorktreeT3Home(yield* HostProcess.WorkingDirectory);
  if (worktreeHome !== undefined) {
    return { baseDir: worktreeHome, source: "worktree" as BaseDirSource };
  }
  if (envHome !== undefined) {
    return { baseDir: yield* configured(envHome), source: "environment" as BaseDirSource };
  }
  const fallbackRaw = present(fallback);
  if (fallbackRaw !== undefined) {
    return { baseDir: yield* configured(fallbackRaw), source: "fallback" as BaseDirSource };
  }
  return {
    baseDir: join(yield* HostProcess.HomeDirectory, ".t3"),
    source: "default" as BaseDirSource,
  };
});

export const resolveBaseDir = Effect.fn(function* (
  explicit: string | undefined,
  fallback?: string | undefined,
) {
  return (yield* resolveBaseDirSelection(explicit, fallback)).baseDir;
});
