import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { uiControlScopes, UiCommandId, UiSettingsSection } from "@t3tools/contracts";
import { Console, Duration, Effect, Layer, Option, References, Schema } from "effect";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

class UiCliError extends Schema.TaggedError<UiCliError>()("UiCliError", { detail: Schema.String }) {
  override get message() {
    return this.detail;
  }
}
const flags = { ...projectLocationFlags, client: Flag.String("client").pipe(Flag.optional) };
const invoke = Effect.fn("cli.ui")(function* (
  options: {
    baseDir: Option.Option<string>;
    client: Option.Option<string>;
    out?: string;
    thread?: Option.Option<string>;
    environment?: Option.Option<string>;
  },
  kind: keyof typeof uiControlScopes,
  command?: string,
  section?: string,
) {
  if (section !== undefined && command !== "open-settings")
    return yield* new UiCliError({ detail: "--section requires open-settings" });
  const thread = options.thread ? Option.getOrUndefined(options.thread) : undefined;
  const environment = options.environment ? Option.getOrUndefined(options.environment) : undefined;
  if ((thread !== undefined || environment !== undefined) && command !== "thread.open")
    return yield* new UiCliError({ detail: "--thread and --environment require thread.open" });
  if (command === "thread.open" && thread === undefined)
    return yield* new UiCliError({ detail: "thread.open requires --thread" });
  const config = yield* resolveCliAuthConfig(options, yield* GlobalFlag.LogLevel);
  const live = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(live)) return yield* new UiCliError({ detail: "Server is not running" });
  yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      auth.issueSession({
        label: "t3 ui",
        ttl: Duration.minutes(1),
        scopes: [uiControlScopes[kind]],
      }),
      (issued) => auth.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const http = yield* HttpClient.HttpClient;
    const body = yield* HttpBody.json({
      client: Option.getOrUndefined(options.client),
      operation: { kind, command, section, thread, environment },
    });
    const response = yield* http
      .post(new URL("/api/ui", live.value.origin), {
        headers: { authorization: `Bearer ${session.token}` },
        body,
      })
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
    if (response.status !== 200) return yield* new UiCliError({ detail: yield* response.text });
    if (options.out !== undefined) {
      const path = yield* Path.Path;
      const output = path.resolve(options.out);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const inWorktree = yield* spawner
        .string(
          ChildProcess.make(
            "git",
            ["-C", path.dirname(output), "rev-parse", "--is-inside-work-tree"],
            { stderr: "ignore" },
          ),
        )
        .pipe(Effect.orElseSucceed(() => ""));
      if (inWorktree.trim() === "true")
        yield* Console.warn("Screenshot destination is inside a Git worktree.");
      yield* fs.writeFile(output, new Uint8Array(yield* response.arrayBuffer));
    } else {
      yield* Console.log(yield* response.text);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(
        FetchHttpClient.layer,
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
        ),
      ),
    ),
  );
});
export const uiCommand = Command.make("ui").pipe(
  Command.withSubcommands([
    Command.make("screenshot", { ...flags, out: Flag.String("out") }, (options) =>
      invoke(options, "screenshot"),
    ),
    Command.make("clients", flags, (options) => invoke(options, "clients")),
    Command.make("list", flags, (options) => invoke(options, "list")),
    Command.make("state", flags, (options) => invoke(options, "state")),
    Command.make(
      "run",
      {
        ...flags,
        command: Argument.Literals("id", UiCommandId.literals),
        section: Flag.Literals("section", UiSettingsSection.literals).pipe(Flag.optional),
        thread: Flag.String("thread").pipe(
          Flag.withDescription("Thread id for thread.open."),
          Flag.optional,
        ),
        environment: Flag.String("environment").pipe(
          Flag.withDescription("Environment id for thread.open, when more than one is connected."),
          Flag.optional,
        ),
      },
      (options) => invoke(options, "run", options.command, Option.getOrUndefined(options.section)),
    ),
  ]),
);
