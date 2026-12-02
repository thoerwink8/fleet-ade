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
  options: { baseDir: Option.Option<string>; client: Option.Option<string> },
  kind: "clients" | "list" | "state" | "run",
  command?: string,
  section?: string,
) {
  if (section !== undefined && command !== "open-settings")
    return yield* new UiCliError({ detail: "--section requires open-settings" });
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
      operation: { kind, command, section },
    });
    const response = yield* http
      .post(new URL("/api/ui", live.value.origin), {
        headers: { authorization: `Bearer ${session.token}` },
        body,
      })
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
    const output = yield* response.text;
    if (response.status !== 200) return yield* new UiCliError({ detail: output });
    yield* Console.log(output);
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
    Command.make("clients", flags, (options) => invoke(options, "clients")),
    Command.make("list", flags, (options) => invoke(options, "list")),
    Command.make("state", flags, (options) => invoke(options, "state")),
    Command.make(
      "run",
      {
        ...flags,
        command: Argument.Literals("id", UiCommandId.literals),
        section: Flag.Literals("section", UiSettingsSection.literals).pipe(Flag.optional),
      },
      (options) => invoke(options, "run", options.command, Option.getOrUndefined(options.section)),
    ),
  ]),
);
