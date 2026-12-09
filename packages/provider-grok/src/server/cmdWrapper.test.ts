// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeGrokAcpRuntime } from "./acpSupport.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "Grok ACP through a .cmd wrapper binaryPath",
  () => {
    // The status probe passes no runtime mode; sessions and text generation pass one.
    it.live.each([undefined, "full-access"] as const)(
      "completes initialize when binaryPath is a proxy-setting .cmd wrapper (runtimeMode %s)",
      (runtimeMode) =>
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-grok-cmd-"));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
          );
          const agentPath = NodePath.join(
            import.meta.dirname,
            "testFixtures",
            "grok-model-selection-agent.mjs",
          );
          const wrapperPath = NodePath.join(directory, "grok-wrapper.cmd");
          NodeFS.writeFileSync(
            wrapperPath,
            [
              "@echo off",
              "set HTTPS_PROXY=http://127.0.0.1:9",
              "set HTTP_PROXY=http://127.0.0.1:9",
              "set ALL_PROXY=http://127.0.0.1:9",
              `"${process.execPath}" "${agentPath}" %*`,
              "",
            ].join("\r\n"),
          );
          const result = yield* Effect.scoped(
            Effect.gen(function* () {
              const acp = yield* makeGrokAcpRuntime({
                grokSettings: { binaryPath: wrapperPath },
                environment: process.env,
                cwd: directory,
                ...(runtimeMode === undefined ? {} : { runtimeMode }),
                clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
              });
              return yield* acp.initialize();
            }),
          ).pipe(Effect.timeout("15 seconds"));
          assert.equal(result.protocolVersion, 1);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  },
);
