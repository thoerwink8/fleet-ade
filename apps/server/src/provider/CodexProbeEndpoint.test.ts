import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { checkCodexProviderStatus } from "./CodexProvider.ts";
import { FAKE_APP_SERVER } from "./CodexFakeAppServer.testkit.ts";

const decodeSettings = Schema.decodeSync(CodexSettings);

const probeWith = (config: { readonly modelProvider?: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostEnvironment = yield* HostProcess.Environment;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-probe-" });
    const home = path.join(directory, "home");
    yield* fs.makeDirectory(home, { recursive: true });
    yield* fs.writeFileString(
      path.join(home, "config.toml"),
      `[model_providers.gateway]\nbase_url = "http://127.0.0.1:1/v1"\nexperimental_bearer_token = "tok-should-never-show"\n`,
    );
    const log = path.join(directory, "requests.log");
    yield* fs.writeFileString(log, "");
    const binaryPath = writeFakeCli({
      directory,
      name: "codex",
      source: FAKE_APP_SERVER,
      env: { FAKE_CODEX_LOG: log, FAKE_CODEX_HOME: home },
    });
    const status = yield* checkCodexProviderStatus(
      decodeSettings({ binaryPath, homePath: home, ...config }),
      undefined,
      { PATH: hostEnvironment.PATH ?? "", PATHEXT: hostEnvironment.PATHEXT ?? "" },
    );
    const lines = (yield* fs.readFileString(log)).split("\n").filter((line) => line !== "");
    return { status, lines };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect(
  "reads the models and skills of a Codex that is not logged in when a provider is picked",
  () =>
    Effect.gen(function* () {
      const { status, lines } = yield* probeWith({ modelProvider: "gateway" });
      assert.include(lines, "REQUEST skills/list");
      assert.include(lines, "REQUEST model/list");
      assert.isTrue(lines.some((line) => /^ARGS .*model_provider=\W*gateway/.test(line)));
      assert.strictEqual(status.status, "ready");
      assert.strictEqual(status.auth.label, "接入点：gateway");
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-fake"],
      );
      assert.deepStrictEqual(
        status.skills.map((skill) => skill.name),
        ["fake-skill"],
      );
      assert.notInclude(JSON.stringify(status), "tok-should-never-show");
    }),
);

it.effect("still stops at the login prompt when no provider is picked", () =>
  Effect.gen(function* () {
    const { status, lines } = yield* probeWith({});
    assert.notInclude(lines, "REQUEST skills/list");
    assert.notInclude(lines, "REQUEST model/list");
    assert.strictEqual(status.status, "error");
    assert.strictEqual(status.auth.status, "unauthenticated");
    assert.deepStrictEqual(status.models, []);
  }),
);
