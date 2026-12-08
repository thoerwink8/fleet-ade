import * as Console from "effect/Console";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class ScenarioError extends Schema.TaggedError<ScenarioError>()("ScenarioError", {
  message: Schema.String,
}) {}

interface RunOptions {
  readonly cwd?: string;
  /** Replaces the inherited environment when given. */
  readonly env?: NodeJS.ProcessEnv;
  /** Exit codes that are answers, not failures. Defaults to 0 only. */
  readonly allowExit?: ReadonlyArray<number>;
  /** Prints the command's output to stderr as it arrives, keeping stdout for results. */
  readonly echo?: boolean;
}

const collect = <E>(stream: Stream.Stream<Uint8Array, E>, echo: boolean) =>
  echo
    ? stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.tap((line) => Console.error(line)),
        Stream.runCollect,
        Effect.map((lines) => [...lines].join("\n")),
      )
    : Stream.mkString(Stream.decodeText(stream));

interface RetryOptions {
  /** Tries after the first one. */
  readonly retries?: number;
  readonly delay?: Duration.Input;
}

/**
 * Runs a delete again while it fails. On Windows a file a process still has open, or one the
 * virus scanner is reading, cannot be deleted, and lets go a moment later.
 */
export const retryLocked = <A, E, R>(
  remove: Effect.Effect<A, E, R>,
  options: RetryOptions = {},
): Effect.Effect<A, E, R> =>
  remove.pipe(
    Effect.retry({
      schedule: Schedule.spaced(options.delay ?? "500 millis"),
      times: options.retries ?? 20,
    }),
  );

/** Deletes a directory tree, waiting out locked files; one that is not there is fine. */
export const removeTree = (fs: FileSystem.FileSystem, target: string, options?: RetryOptions) =>
  retryLocked(fs.remove(target, { recursive: true, force: true }), options);

/** Runs a command to its end and returns what it printed. */
export const run = Effect.fn("scenario.run")(
  function* (program: string, args: ReadonlyArray<string>, options: RunOptions = {}) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(program, [...args], {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env, extendEnv: false }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collect(child.stdout, options.echo === true),
        collect(child.stderr, options.echo === true),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (!(options.allowExit ?? [0]).includes(exitCode)) {
      return yield* new ScenarioError({
        message: `${program} ${args.slice(0, 3).join(" ")} exited with ${exitCode}: ${stderr.trim().slice(-600)}`,
      });
    }
    return { stdout, stderr, exitCode: Number(exitCode) };
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error._tag === "ScenarioError" ? error : new ScenarioError({ message: String(error) }),
  ),
);
