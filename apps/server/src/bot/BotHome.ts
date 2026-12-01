import { BotId, type ThreadId } from "@t3tools/contracts";
import { buildBotPreambleSections } from "@t3tools/provider-core/server/botPreamble";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export class BotHomeReadError extends Schema.TaggedError<BotHomeReadError>()("BotHomeReadError", {
  botId: BotId,
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read the bot home.";
  }
}

export class BotHome extends Context.Service<
  BotHome,
  {
    readonly read: (input: {
      readonly botId: BotId;
      readonly name: string;
    }) => Effect.Effect<ReadonlyArray<string>, BotHomeReadError>;
    /** Sections for an active bot on this thread. Paused, retired, and other threads get nothing. */
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<
      ReadonlyArray<string> | undefined,
      BotHomeReadError | ProjectionStore.ProjectionStoreV2Error
    >;
  }
>()("t3/bot/BotHome") {}

const HOME_FILES = ["SOUL.md", "MEMORY.md", "RULES.md"] as const;

/** A bot id is one directory name. Anything else would read outside `bots/`. */
function isBotPathSegment(botId: string): boolean {
  return botId !== "." && botId !== ".." && !botId.includes("/") && !botId.includes("\\");
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const readOptional = (botId: BotId, filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.mapError((cause) => new BotHomeReadError({ botId, path: filePath, cause })),
    );

  const read: BotHome["Service"]["read"] = Effect.fn("BotHome.read")(function* (input) {
    if (!isBotPathSegment(input.botId)) {
      return yield* new BotHomeReadError({
        botId: input.botId,
        path: input.botId,
        cause: "Bot id is not a single path segment.",
      });
    }
    const home = path.join(config.stateDir, "bots", input.botId);
    const [soul, memory, rules] = yield* Effect.all(
      HOME_FILES.map((file) => readOptional(input.botId, path.join(home, file))),
      { concurrency: HOME_FILES.length },
    );
    return buildBotPreambleSections({
      toolsText: "",
      soul: soul ?? "",
      name: input.name,
      memory: memory ?? "",
      rules: rules ?? "",
    });
  });

  const forThread: BotHome["Service"]["forThread"] = Effect.fn("BotHome.forThread")(
    function* (threadId) {
      const bot = yield* projections.getActiveBotByThread(threadId);
      if (bot === null) return undefined;
      return yield* read({ botId: bot.id, name: bot.name });
    },
  );

  return BotHome.of({ read, forThread });
});

export const layer = Layer.effect(BotHome, make);
