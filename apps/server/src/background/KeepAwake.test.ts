import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Wsl from "../environment/wsl.ts";
import * as KeepAwake from "./KeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("WSL detection", () => {
  it.each([
    ["6.6.87.2-microsoft-standard-WSL2", true],
    ["4.4.0-19041-Microsoft", true],
    ["6.8.0-45-generic", false],
  ])("kernel release %s is WSL: %s", (release, expected) => {
    expect(Wsl.isWslKernelRelease(release)).toBe(expected);
  });

  const detect = (platform: NodeJS.Platform, release: string | undefined) => {
    const reads: Array<string> = [];
    const layer = FileSystem.layerNoop({
      readFileString: (path) => {
        reads.push(path);
        return release === undefined
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFileString",
              }),
            )
          : Effect.succeed(release);
      },
    });
    return Wsl.detectWsl(platform).pipe(
      Effect.provide(layer),
      Effect.map((isWsl) => ({ isWsl, reads })),
    );
  };

  it.effect("reads the kernel release on linux and reports WSL only for a Microsoft kernel", () =>
    Effect.gen(function* () {
      expect(yield* detect("linux", "6.6.87.2-microsoft-standard-WSL2")).toEqual({
        isWsl: true,
        reads: ["/proc/sys/kernel/osrelease"],
      });
      expect((yield* detect("linux", "6.8.0-45-generic")).isWsl).toBe(false);
    }),
  );

  it.effect("falls back to not WSL when the kernel release cannot be read", () =>
    Effect.gen(function* () {
      expect((yield* detect("linux", undefined)).isWsl).toBe(false);
    }),
  );

  it.effect("never reads the file, and is not WSL, on other platforms", () =>
    Effect.gen(function* () {
      for (const platform of ["win32", "darwin"] as const) {
        expect(yield* detect(platform, "6.6.87.2-microsoft-standard-WSL2")).toEqual({
          isWsl: false,
          reads: [],
        });
      }
    }),
  );
});

describe("KeepAwake.inhibitorProcess", () => {
  const stdinOf = (platform: NodeJS.Platform, isWsl: boolean) => {
    const command = KeepAwake.inhibitorCommand(platform, 4242, isWsl);
    if (command === undefined) throw new Error("no command");
    const process = KeepAwake.inhibitorProcess(command);
    if (process._tag !== "StandardCommand") throw new Error("not a standard command");
    return process.options.stdin;
  };

  // The WSL hold ends when stdin closes, so an ignored stdin ends it at once.
  it("spawns the WSL hold with a stdin pipe and every other hold with stdin ignored", () => {
    expect(stdinOf("linux", true)).toBe("pipe");
    expect(stdinOf("linux", false)).toBe("ignore");
    expect(stdinOf("darwin", false)).toBe("ignore");
    expect(stdinOf("win32", false)).toBe("ignore");
  });
});

const WAIT_LOOP = 'while kill -0 "$0" 2>/dev/null; do sleep 5; done';

/** What systemd-inhibit runs: everything after `--mode=block`. */
function linuxHelperArgs(pid: number): ReadonlyArray<string> {
  const args = KeepAwake.inhibitorCommand("linux", pid, false)?.args ?? [];
  return args.slice(args.indexOf("--mode=block") + 1);
}

describe("KeepAwake.inhibitorCommand", () => {
  it("inside WSL holds the Windows host awake through powershell.exe on a stdin pipe", () => {
    const command = KeepAwake.inhibitorCommand("linux", 4242, true);
    expect(command?.command).toBe("powershell.exe");
    expect(command?.stdin).toBe("pipe");
    const script = command?.args.at(-1) ?? "";
    expect(script).toContain("SetThreadExecutionState([uint32]2147483649)");
    expect(script).toContain("[Console]::In.ReadToEnd()");
    // Windows cannot wait on a Linux pid.
    expect(script).not.toContain("Wait-Process");
    expect(script).not.toContain("4242");
  });

  it("outside WSL no command needs a stdin pipe", () => {
    expect(KeepAwake.inhibitorCommand("linux", 4242, false)?.stdin).toBeUndefined();
  });

  it("linux waits with a sh loop, not tail --pid on /dev/null (uutils tail spins on it)", () => {
    const command = KeepAwake.inhibitorCommand("linux", 4242, false);
    expect(command?.command).toBe("systemd-inhibit");
    expect(command?.args).not.toContain("tail");
    expect(linuxHelperArgs(4242)).toEqual(["sh", "-c", WAIT_LOOP, "4242"]);
  });

  it("darwin and win32 commands are unchanged", () => {
    expect(KeepAwake.inhibitorCommand("darwin", 4242, false)).toEqual({
      command: "caffeinate",
      args: ["-i", "-w", "4242"],
    });
    expect(KeepAwake.inhibitorCommand("win32", 4242, false)).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$t = Add-Type -Name Power -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void]$t::SetThreadExecutionState([uint32]2147483649); Wait-Process -Id 4242`,
      ],
    });
  });
});

// Runs the helper directly, without systemd-inhibit (CI has no logind). Real processes, so Linux
// and macOS only: the Windows shell cannot see native pids.
describe("KeepAwake linux helper process", () => {
  const spawnHelper = (pid: number) => {
    const [command = "sh", ...args] = linuxHelperArgs(pid);
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* spawner.spawn(ChildProcess.make(command, args));
    });
  };

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "exits with code 0 after the server process exits, and not before",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const server = yield* spawner.spawn(ChildProcess.make("sleep", ["60"]));
        const helper = yield* spawnHelper(server.pid);
        expect(yield* helper.isRunning).toBe(true);

        yield* server.kill();
        expect(yield* helper.exitCode).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "exits with code 0 when the server pid is already gone",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gone = yield* spawner.spawn(ChildProcess.make("true", []));
        yield* gone.exitCode;
        const helper = yield* spawnHelper(gone.pid);
        expect(yield* helper.exitCode).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
