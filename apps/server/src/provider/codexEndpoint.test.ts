import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkCodexEndpoint, type CodexEndpointCheck } from "./codexEndpoint.ts";

const check = (input: {
  readonly name: string;
  readonly config: string | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  /** Pass the home as `CODEX_HOME` instead of the instance's own home path. */
  readonly viaEnvironment?: boolean;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-endpoint-" });
    if (input.config !== undefined) {
      yield* fs.writeFileString(path.join(home, "config.toml"), input.config);
    }
    return yield* checkCodexEndpoint({
      name: input.name,
      homePath: input.viaEnvironment ? undefined : home,
      environment: {
        ...input.environment,
        ...(input.viaEnvironment ? { CODEX_HOME: home } : {}),
      },
    });
  }).pipe(Effect.provide(NodeServices.layer));

const problem = (result: CodexEndpointCheck) => (result.status === "problem" ? result : undefined);

it.effect("is ready when the entry holds a token, and never shows it", () =>
  Effect.gen(function* () {
    const result = yield* check({
      name: "gateway",
      config: `[model_providers.gateway]\nexperimental_bearer_token = "tok-secret"\n`,
    });
    expect(result).toEqual({ status: "ready" });
  }),
);

it.effect("is ready when the entry's env_key variable is set, here or in CODEX_HOME's config", () =>
  Effect.gen(function* () {
    const config = `[model_providers.hosted]\nenv_key = "HOSTED_KEY_VAR"\n`;
    expect(yield* check({ name: "hosted", config, environment: { HOSTED_KEY_VAR: "v" } })).toEqual({
      status: "ready",
    });
    expect(
      yield* check({
        name: "hosted",
        config,
        environment: { HOSTED_KEY_VAR: "v" },
        viaEnvironment: true,
      }),
    ).toEqual({ status: "ready" });
  }),
);

it.effect("does not look for the env_key variable when the entry holds a token", () =>
  Effect.gen(function* () {
    const result = yield* check({
      name: "both",
      config: `[model_providers.both]
env_key = "UNSET_KEY_VAR"
experimental_bearer_token = "tok-secret"
`,
      environment: {},
    });
    expect(result).toEqual({ status: "ready" });
  }),
);

it.effect("is ready when the entry asks for no key at all, as a local model does", () =>
  Effect.gen(function* () {
    const result = yield* check({
      name: "local",
      config: `[model_providers.local]\nbase_url = "http://127.0.0.1:11434/v1"\n`,
    });
    expect(result).toEqual({ status: "ready" });
  }),
);

it.effect("treats a blank variable as not set, and names it without any value", () =>
  Effect.gen(function* () {
    const result = problem(
      yield* check({
        name: "hosted",
        config: `[model_providers.hosted]\nenv_key = "HOSTED_KEY_VAR"\n`,
        environment: { HOSTED_KEY_VAR: "   " },
      }),
    );
    expect(result?.auth).toBe("unauthenticated");
    expect(result?.message).toContain("HOSTED_KEY_VAR");
    expect(result?.message).toContain("运行这个智能体的电脑上");
    expect(result?.message).not.toContain("这台电脑");
  }),
);

it.effect("tells a missing file, a broken file, and a missing entry apart", () =>
  Effect.gen(function* () {
    const noFile = problem(yield* check({ name: "x", config: undefined }));
    const broken = problem(
      yield* check({ name: "x", config: `[model_providers\ntoken = "tok-secret"` }),
    );
    const noEntry = problem(
      yield* check({ name: "x", config: `[model_providers.other]\nbase_url = "http://a/v1"\n` }),
    );
    expect(noFile?.message).toContain("运行这个智能体的电脑上没有 Codex 配置文件");
    expect(broken?.message).toContain("格式有误");
    expect(noEntry?.message).toContain("没有接入点“x”");
    for (const result of [noFile, broken, noEntry]) {
      expect(result?.auth).toBe("unknown");
      expect(result?.message).toContain("设置 → 智能体 → Codex");
      expect(result?.message).not.toContain("tok-secret");
    }
  }),
);
