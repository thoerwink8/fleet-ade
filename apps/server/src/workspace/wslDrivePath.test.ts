import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { toWslDrivePath } from "./wslDrivePath.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const drivePath = "C:\\Users\\me\\notes.md";

// PATH holds only the temp dir, so a `wslpath` is whatever script the test writes there (or none).
const makeLinuxHost = Effect.fn("makeLinuxHost")(function* (wslpathScript?: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-wslpath-bin-" });
  if (wslpathScript !== undefined) {
    const wslpath = path.join(binDir, "wslpath");
    yield* fileSystem.writeFileString(wslpath, `#!/bin/sh\n${wslpathScript}\n`).pipe(Effect.orDie);
    yield* fileSystem.chmod(wslpath, 0o755).pipe(Effect.orDie);
  }
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: binDir }),
    );
});

// The caller (a chip for a `C:\` path in an agent message) also runs on Linux servers without WSL.
describe.skipIf(isWindows)("toWslDrivePath on a Linux host", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("returns the path as written when wslpath is not installed", () =>
      Effect.gen(function* () {
        const underLinux = yield* makeLinuxHost();
        expect(yield* underLinux(toWslDrivePath(drivePath))).toBe(drivePath);
      }),
    );

    it.effect("returns the path as written when wslpath exits non-zero", () =>
      Effect.gen(function* () {
        const underLinux = yield* makeLinuxHost("echo 'wslpath: no such distro' >&2\nexit 1");
        expect(yield* underLinux(toWslDrivePath(drivePath))).toBe(drivePath);
      }),
    );

    it.effect("returns the path as written when wslpath never answers", () =>
      Effect.gen(function* () {
        const underLinux = yield* makeLinuxHost("exec /bin/sleep 3600");
        const fiber = yield* underLinux(toWslDrivePath(drivePath)).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        // Let the spawn begin so the one-second timer is registered before the clock moves.
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 second");
        // Without the timeout this join waits on the hour-long sleep and the test times out.
        expect(yield* Fiber.join(fiber)).toBe(drivePath);
      }),
    );
  });
});
