import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { readOrCreateLauncherId } from "./DesktopSshEnvironment.ts";

const filePath = "/state/ssh-launcher-id";
const storedId = "0123456789abcdef0123456789abcdef";

const platformError = (
  _tag: "NotFound" | "PermissionDenied",
  method: "readFileString" | "writeFileString",
) =>
  PlatformError.systemError({
    _tag,
    module: "FileSystem",
    method,
    pathOrDescriptor: filePath,
  });

const run = (options: {
  readonly read: Effect.Effect<string, PlatformError.PlatformError>;
  readonly writeFails?: boolean;
}) =>
  Effect.gen(function* () {
    const writes: Array<{ readonly path: string; readonly data: string }> = [];
    const fileSystem = FileSystem.makeNoop({
      readFileString: () => options.read,
      writeFileString: (path, data) =>
        options.writeFails
          ? Effect.fail(platformError("PermissionDenied", "writeFileString"))
          : Effect.sync(() => {
              writes.push({ path, data });
            }),
    });
    const random = SecureRandom.make((size) => new Uint8Array(size).fill(0xab));
    const result = yield* readOrCreateLauncherId(filePath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    return { result, writes };
  });

it.effect("creates and stores a 32-hex launcher ID when the file does not exist", () =>
  Effect.gen(function* () {
    const { result, writes } = yield* run({
      read: Effect.fail(platformError("NotFound", "readFileString")),
    });
    assert.match(result ?? "", /^[0-9a-f]{32}$/u);
    assert.deepStrictEqual(writes, [{ path: filePath, data: `${result}\n` }]);
  }),
);

it.effect("returns a valid stored launcher ID without writing", () =>
  Effect.gen(function* () {
    const { result, writes } = yield* run({ read: Effect.succeed(`${storedId}\n`) });
    assert.strictEqual(result, storedId);
    assert.deepStrictEqual(writes, []);
  }),
);

it.effect.each(["", "not-an-id", storedId.slice(1), `${storedId}0`, storedId.toUpperCase()])(
  "replaces an invalid stored launcher ID %j",
  (stored) =>
    Effect.gen(function* () {
      const { result, writes } = yield* run({ read: Effect.succeed(stored) });
      assert.match(result ?? "", /^[0-9a-f]{32}$/u);
      assert.notStrictEqual(result, stored.trim());
      assert.deepStrictEqual(writes, [{ path: filePath, data: `${result}\n` }]);
    }),
);

it.effect("returns null without overwriting when the stored ID cannot be read", () =>
  Effect.gen(function* () {
    const { result, writes } = yield* run({
      read: Effect.fail(platformError("PermissionDenied", "readFileString")),
    });
    assert.strictEqual(result, null);
    assert.deepStrictEqual(writes, []);
  }),
);

it.effect("returns null when the new launcher ID cannot be written", () =>
  Effect.gen(function* () {
    const { result } = yield* run({
      read: Effect.fail(platformError("NotFound", "readFileString")),
      writeFails: true,
    });
    assert.strictEqual(result, null);
  }),
);
