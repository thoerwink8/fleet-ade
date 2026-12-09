import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import {
  uiControlScopes,
  UiColorScheme,
  UiCommandId,
  UiSettingsSection,
  UiShootPlan,
  type UiShootManifest,
} from "@t3tools/contracts";
import { Console, Duration, Effect, Layer, Option, References, Schema } from "effect";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import * as UiShoot from "../UiShoot.ts";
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
/**
 * Runs `use` with a window this command owns: a headless browser on this machine that signs in
 * with a link the command issues. Nothing is sent to the server over a route, so only a caller
 * that can open this T3 home can have one, and no `t3 ui` consent applies to it.
 */
const withOwnWindow = Effect.fn("cli.ui.ownWindow")(function* <A, E, R>(
  options: { baseDir: Option.Option<string> },
  use: (shooter: UiShoot.UiShoot["Service"]) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(options, yield* GlobalFlag.LogLevel);
  const live = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(live)) return yield* new UiCliError({ detail: "Server is not running" });
  const auth = EnvironmentAuth.layerRuntime.pipe(
    Layer.provide(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
  );
  // The first run downloads the browser, which can take longer than a tool call waits.
  const browser = Layer.effect(
    PreviewBrowser.PreviewBrowser,
    PreviewBrowser.makePreviewBrowser({ baseDir: config.baseDir, wait: "10 minutes" }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
  return yield* UiShoot.UiShoot.pipe(
    Effect.flatMap(use),
    Effect.provide(
      UiShoot.layer({
        appUrl: live.value.devUrl ?? live.value.origin,
        baseDir: config.baseDir,
      }).pipe(Layer.provide(Layer.merge(auth, browser))),
    ),
  );
});

const reportShots = Effect.fn("cli.ui.reportShots")(function* (manifest: UiShootManifest) {
  yield* Console.log(UiShoot.manifestText(manifest));
  const failed = manifest.shots.filter((shot) => shot.error !== undefined).length;
  if (failed > 0)
    return yield* new UiCliError({ detail: `${failed} of ${manifest.shots.length} shots failed` });
});

const decodePlan = Schema.decodeUnknownEffect(Schema.fromJsonString(UiShootPlan));
const decodePlanValue = Schema.decodeUnknownEffect(UiShootPlan);

/** The flags of one shot, checked by the same schema a plan file and the MCP tool go through. */
export const ownWindowPlan = (flags: {
  path: Option.Option<string>;
  width: Option.Option<number>;
  height: Option.Option<number>;
  colorScheme: Option.Option<"light" | "dark">;
}) =>
  decodePlanValue({
    paths: [Option.getOrElse(flags.path, () => "/")],
    ...(Option.isSome(flags.width) ? { widths: [flags.width.value] } : {}),
    ...(Option.isSome(flags.height) ? { height: flags.height.value } : {}),
    ...(Option.isSome(flags.colorScheme) ? { colorSchemes: [flags.colorScheme.value] } : {}),
  }).pipe(
    Effect.mapError((error) => new UiCliError({ detail: `Invalid option: ${error.message}` })),
  );

const windowFlags = {
  path: Flag.String("path").pipe(
    Flag.withDescription("App route to open in a window of its own, such as /usage."),
    Flag.optional,
  ),
  width: Flag.Int("width").pipe(Flag.optional),
  height: Flag.Int("height").pipe(Flag.optional),
  colorScheme: Flag.Literals("color-scheme", UiColorScheme.literals).pipe(Flag.optional),
};

const screenshot = Effect.fn("cli.ui.screenshotOwn")(function* (options: {
  baseDir: Option.Option<string>;
  client: Option.Option<string>;
  out: string;
  path: Option.Option<string>;
  width: Option.Option<number>;
  height: Option.Option<number>;
  colorScheme: Option.Option<"light" | "dark">;
}) {
  const own =
    Option.isSome(options.path) ||
    Option.isSome(options.width) ||
    Option.isSome(options.height) ||
    Option.isSome(options.colorScheme);
  if (!own) return yield* invoke(options, "screenshot");
  if (Option.isSome(options.client))
    return yield* new UiCliError({
      detail:
        "--client picks a window you opened; --path, --width, --height and --color-scheme use a window of their own",
    });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ prefix: "t3-ui-" }),
    (made) => fs.remove(made, { recursive: true }).pipe(Effect.ignore),
  );
  const plan = yield* ownWindowPlan(options);
  const manifest = yield* withOwnWindow(options, (shooter) => shooter.shoot(plan, directory));
  const output = path.resolve(options.out);
  const shot = manifest.shots[0];
  if (shot !== undefined && shot.error === undefined)
    yield* fs.copyFile(path.join(directory, shot.file), output);
  yield* reportShots({
    outDir: path.dirname(output),
    shots: manifest.shots.map((entry) => ({ ...entry, file: path.basename(output) })),
  });
}, Effect.scoped);

export const uiCommand = Command.make("ui").pipe(
  Command.withSubcommands([
    Command.make("screenshot", { ...flags, ...windowFlags, out: Flag.String("out") }, screenshot),
    Command.make(
      "shoot",
      {
        baseDir: flags.baseDir,
        plan: Flag.String("plan").pipe(
          Flag.withDescription("JSON file: paths, and optionally widths, height, colorSchemes."),
        ),
        outDir: Flag.String("out-dir"),
      },
      (options) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const plan = yield* fs.readFileString(path.resolve(options.plan)).pipe(
            Effect.flatMap(decodePlan),
            Effect.mapError(
              (error) => new UiCliError({ detail: `Invalid plan: ${error.message}` }),
            ),
          );
          yield* reportShots(
            yield* withOwnWindow(options, (shooter) =>
              shooter.shoot(plan, path.resolve(options.outDir)),
            ),
          );
        }),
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
