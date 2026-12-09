import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseCodexConfigEntries } from "./codexConfigEntries.ts";

/** Where to send people who need another way to reach Codex than the account login. */
export const CODEX_SETTINGS_PATH = "设置 → 智能体 → Codex";

export type CodexEndpointCheck =
  | { readonly status: "ready" }
  | {
      readonly status: "problem";
      /** `unauthenticated` when only the key is missing; `unknown` when the entry could not be read. */
      readonly auth: "unauthenticated" | "unknown";
      /** Names the entry and the variable, never a value. */
      readonly message: string;
    };

/**
 * Whether the named `[model_providers.<name>]` entry of the Codex config can be used right now:
 * it exists, and a key it asks for is there. An entry that asks for none (a local model) is
 * ready. The file's credential values are looked at only to know they exist.
 */
export const checkCodexEndpoint = Effect.fn("checkCodexEndpoint")(function* (input: {
  readonly name: string;
  /** The home Codex runs with; empty means the environment's `CODEX_HOME`, then `~/.codex`. */
  readonly homePath: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.fn.Return<CodexEndpointCheck, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const codexHome =
    input.homePath?.trim() || input.environment.CODEX_HOME?.trim() || path.join(home, ".codex");
  const configPath = path.join(codexHome, "config.toml");
  const settings = CODEX_SETTINGS_PATH;
  const unknown = (message: string): CodexEndpointCheck => ({
    status: "problem",
    auth: "unknown",
    message: `${message}请在“${settings}”改回账号登录，或重新选择接入点。`,
  });

  const source = yield* fs.readFileString(configPath).pipe(Effect.result);
  if (source._tag === "Failure") {
    return unknown(
      source.failure.reason._tag === "NotFound"
        ? `接入点“${input.name}”用不了：运行这个智能体的电脑上没有 Codex 配置文件。`
        : `接入点“${input.name}”用不了：读不了运行这个智能体的电脑上的 Codex 配置文件。`,
    );
  }
  const entries = yield* parseCodexConfigEntries(source.success).pipe(Effect.result);
  if (entries._tag === "Failure") {
    return unknown(`接入点“${input.name}”用不了：Codex 配置文件格式有误。`);
  }
  const entry = entries.success.find((candidate) => candidate.name === input.name);
  if (entry === undefined) {
    return unknown(`Codex 配置里没有接入点“${input.name}”。`);
  }
  if (
    entry.bearerToken === undefined &&
    entry.envKey !== undefined &&
    !input.environment[entry.envKey]?.trim()
  ) {
    return {
      status: "problem",
      auth: "unauthenticated",
      message: `接入点“${input.name}”需要环境变量 ${entry.envKey}，但运行这个智能体的电脑上没有设置它。`,
    };
  }
  return { status: "ready" };
});
