import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { isSshAuthFailure } from "./auth.ts";
import { parseSshResolveOutput, remoteStateKey, runSshCommand } from "./command.ts";
import { SshCommandError } from "./errors.ts";
import { sshFailureProbeTimeout } from "./failureGuidance.ts";

const encoder = new TextEncoder();
const isSshCommandError = Schema.is(SshCommandError);

const makeFailedProcess = (input: {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 1)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it.effect("passes an option-shaped alias to ssh as the destination", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "bad hostname\n" }));
    });
    return runSshCommand(
      { alias: "-oProxyCommand=false", hostname: "devbox", username: null, port: null },
      { remoteCommandArgs: ["sh", "-s"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.deepEqual(spawned[0]?.slice(-4), ["--", "-oProxyCommand=false", "sh", "-s"]);
      }),
      Effect.provide(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
        "711bc738002d72fd",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each([
    { name: "default head", keepErrorOutputTail: undefined, exitCode: 1, stderr: "" },
    {
      name: "opt-in tail",
      keepErrorOutputTail: true,
      exitCode: 1,
      stderr: "stderr failure ".repeat(400),
    },
    { name: "successful output", keepErrorOutputTail: true, exitCode: 0, stderr: "" },
  ])("preserves process output: $name", ({ keepErrorOutputTail, exitCode, stderr }) =>
    Effect.gen(function* () {
      const prefix = `HEAD\n${"verbose-prefix ".repeat(400)}`;
      const secret = "synthetic-secret".repeat(400);
      const diagnostic = "\nPANIC: emulator SDK is broken\n";
      const stdout = `${prefix}{"credential":"${secret}"}${diagnostic}`;
      const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Replace only the SSH endpoint with a real, deterministic process.
      const spawner = ChildProcessSpawner.make(() =>
        nativeSpawner.spawn(
          ChildProcess.make(process.execPath, [
            "-e",
            `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`,
          ]),
        ),
      );
      const command = runSshCommand(
        { alias: "synthetic-fixture", hostname: "synthetic-fixture", username: null, port: null },
        keepErrorOutputTail === undefined ? {} : { keepErrorOutputTail },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      if (exitCode === 0) {
        assert.deepEqual(yield* command, { stdout, stderr });
        return;
      }
      const failure = yield* Effect.flip(command);
      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.exitCode, 1);
      assert.equal(failure.stderr, stderr);
      assert.equal(failure.message, stderr.trim() || failure.stdout?.trim());
      const redacted = `${prefix}{"credential":"[redacted]"}${diagnostic}`;
      assert.equal(
        failure.stdout,
        keepErrorOutputTail
          ? `[truncated]\n${redacted.slice(-4_000)}`
          : `${redacted.slice(0, 4_000)}\n[truncated]`,
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "a timed-out command leaves no helper running that ignored SIGTERM",
    () =>
      Effect.gen(function* () {
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Stands in for ssh and a ProxyCommand: ssh exits on SIGTERM, the proxy ignores it.
        const spawner = ChildProcessSpawner.make((command) =>
          nativeSpawner.spawn(
            ChildProcess.make(
              process.execPath,
              [
                "-e",
                `const proxy = require("node:child_process").spawn("sh", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" });
              process.stdout.write(proxy.pid + "\\n");
              setInterval(() => {}, 1000);`,
              ],
              command._tag === "StandardCommand" ? command.options : {},
            ),
          ),
        );
        const failure = yield* runSshCommand(
          { alias: "synthetic-fixture", hostname: "synthetic-fixture", username: null, port: null },
          { timeoutMs: 1_000, keepErrorOutputTail: true },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.flip,
        );
        assert.instanceOf(failure, SshCommandError);
        assert.equal(failure.message, "SSH command timed out after 1000ms.");
        const proxyPid = Number(failure.stdout?.trim());
        assert.isTrue(Number.isSafeInteger(proxyPid) && proxyPid > 1);
        const state = (yield* nativeSpawner.string(
          ChildProcess.make("ps", ["-p", String(proxyPid), "-o", "stat="]),
        )).trim();
        if (state !== "" && !state.startsWith("Z")) process.kill(proxyPid, "SIGKILL");
        assert.isTrue(state === "" || state.startsWith("Z"), `proxy still running (${state})`);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("enables server-alive checks for long remote commands", () =>
    Effect.gen(function* () {
      // Ask OpenSSH for its effective configuration without opening a connection.
      const { stdout } = yield* runSshCommand(
        { alias: "synthetic-fixture", hostname: "synthetic-fixture", username: null, port: null },
        { preHostArgs: ["-F", "none", "-G"], timeoutMs: 900_000 },
      );
      assert.match(stdout, /^serveraliveinterval 15\r?$/mu);
      assert.match(stdout, /^serveralivecountmax 3\r?$/mu);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("keeps redacted output the command emitted before timing out", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.concat(
            Stream.make(encoder.encode('PROGRESS: extracting\n{"credential":"pairing-secret"}\n')),
            Stream.never,
          ),
          stderr: Stream.concat(
            Stream.make(encoder.encode("REMOTE: waiting for archive extraction\n")),
            Stream.never,
          ),
          all: Stream.empty,
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "devbox", hostname: "devbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000, keepErrorOutputTail: true },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.exitCode, null);
      assert.equal(failure.stdout, 'PROGRESS: extracting\n{"credential":"[redacted]"}\n');
      assert.equal(failure.stderr, "REMOTE: waiting for archive extraction\n");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner)));
  });

  const changedKeyStderr =
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n" +
    "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\n" +
    "  ssh-keygen -f '/home/me/.ssh/known_hosts' -R 'devbox'\r\n" +
    "Host key verification failed.\r\n";

  it.effect.each([
    {
      name: "quotes the terminal command for a POSIX shell",
      target: { alias: "my host", username: "o'brien" },
      platform: "linux",
      stderr: "Host key verification failed.\r\n",
      expected: ["`ssh 'o'\\''brien@my host'`"],
    },
    {
      name: "quotes the terminal command for a Windows shell",
      target: { alias: "my host", username: "me" },
      platform: "win32",
      stderr: "Host key verification failed.\r\n",
      expected: ['`ssh "me@my host"`'],
    },
    {
      name: "keeps an option-shaped alias out of the option list",
      target: { alias: "-oProxyCommand=false", username: null },
      platform: "linux",
      stderr: "Host key verification failed.\r\n",
      expected: ["`ssh -- -oProxyCommand=false`"],
    },
    {
      name: "reports a changed host key when the previous fingerprint cannot be read",
      target: { alias: "devbox", username: null },
      platform: "linux",
      stderr: changedKeyStderr,
      expected: [
        "has changed",
        "was not in the ssh output",
        "could not be read from local ssh config",
        "trusted channel before you change known_hosts",
        "-R 'devbox'",
      ],
    },
  ] as const)("$name", ({ target, platform, stderr, expected }) => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: "", stderr, exitCode: 255 })),
    );
    return runSshCommand({ ...target, hostname: "devbox", port: null }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.isTrue(isSshCommandError(error));
        for (const text of expected) assert.include(error.message, text);
        if (isSshCommandError(error)) assert.equal(error.stderr, stderr);
      }),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Captured from OpenSSH_9.6p1 Ubuntu-3ubuntu13.20. Reproduction is in the PR.
  const unknownHostStderr =
    "No ED25519 host key is known for [127.0.0.1]:2229 and you have requested strict checking.\r\nHost key verification failed.\r\n";
  const changedHostStderr =
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n" +
    "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\n" +
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n" +
    "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\r\n" +
    "Someone could be eavesdropping on you right now (man-in-the-middle attack)!\r\n" +
    "It is also possible that a host key has just been changed.\r\n" +
    "The fingerprint for the ED25519 key sent by the remote host is\n" +
    "SHA256:U//wREyyNOdVYu7umSNdtHua5g6JktsCetn+e3ZhKko.\r\n" +
    "Please contact your system administrator.\r\n" +
    "Add correct host key in /tmp/ssh-repro-614/known_hosts to get rid of this message.\r\n" +
    "Offending ED25519 key in /tmp/ssh-repro-614/known_hosts:1\r\n" +
    "  remove with:\r\n" +
    "  ssh-keygen -f '/tmp/ssh-repro-614/known_hosts' -R '[127.0.0.1]:2229'\r\n" +
    "Host key for [127.0.0.1]:2229 has changed and you have requested strict checking.\r\n" +
    "Host key verification failed.\r\n";
  const authRejectedStderr = "ubuntu@127.0.0.1: Permission denied (publickey).\r\n";
  const matchConfigStderr =
    "Missing Match criteria for host\r\n" +
    "/tmp/ssh-repro-614/bad-match.conf line 1: Bad Match condition\r\n" +
    "/tmp/ssh-repro-614/bad-match.conf: terminating, 1 bad configuration options\r\n";
  const hostConfigStderr =
    '/tmp/ssh-repro-614/bad-host.conf line 1: no argument after keyword "host"\r\n' +
    "/tmp/ssh-repro-614/bad-host.conf: terminating, 1 bad configuration options\r\n";
  const resolveStderr =
    "ssh: Could not resolve hostname nosuch-fleet-ade-614.invalid: Name or service not known\r\n";
  const refusedStderr = "ssh: connect to host 127.0.0.1 port 1: Connection refused\r\n";
  const timedOutStderr = "ssh: connect to host 192.0.2.1 port 22: Connection timed out\r\n";
  const diskFullStderr = "bash: line 1: echo: write error: No space left on device\n";
  const readOnlyStderr = "bash: line 1: /tmp/ssh-repro-614/ro/newfile: Read-only file system\n";
  const filePermissionStderr = "cat: /etc/shadow: Permission denied\n";
  const hashedKnownHostListing =
    "# Host [127.0.0.1]:2229 found: line 1 \n" +
    "|1|tVQXd/uxgIZ5rQ7dI17ThgwKI8Y=|0rM/GV15JamC632q3+yR+q1qPfw= ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN1Mryd7fGCOxWR/rm2h5qtmqCGGITw4uYLMPMiFunhx\n";
  const hashedFingerprint =
    "256 SHA256:qeyLLZVBatHISY8A8IzQSNfkioapKZWvNe633CAIb+k |1|tVQXd/uxgIZ5rQ7dI17ThgwKI8Y=|0rM/GV15JamC632q3+yR+q1qPfw= (ED25519)\n";
  const twoKnownHostListing =
    "# Host [127.0.0.1]:2229 found: line 1 \n" +
    "[127.0.0.1]:2229 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDnfeW4JjNdjswA348OsCv93C4GanRviYfHsocaJs1f4\n" +
    "# Host [127.0.0.1]:2229 found: line 2 \n" +
    "[127.0.0.1]:2229 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJhVx533beLe9HHTKUBucp9O4KnP4RSVGz62V0kxrxxM\n";
  const port22Listing =
    "# Host example.test found: line 1 \n" +
    "example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN1Mryd7fGCOxWR/rm2h5qtmqCGGITw4uYLMPMiFunhx\n";
  const port22Fingerprint =
    "256 SHA256:qeyLLZVBatHISY8A8IzQSNfkioapKZWvNe633CAIb+k example.test (ED25519)\n";

  const runScriptedFailure = (input: {
    readonly stderr: string;
    readonly exitCode: number;
    readonly preHostArgs?: ReadonlyArray<string>;
    readonly remoteCommandArgs?: ReadonlyArray<string>;
    readonly respond?: (
      program: string,
      args: ReadonlyArray<string>,
    ) => { readonly stdout: string; readonly stderr: string; readonly exitCode: number };
  }) => {
    const calls: Array<{ program: string; args: string[] }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) {
        return Effect.die("expected a standard command");
      }
      const args = command.args.map(String);
      calls.push({ program: command.command, args });
      const scripted = input.respond?.(command.command, args) ?? {
        stdout: "",
        stderr: input.stderr,
        exitCode: input.exitCode,
      };
      return Effect.succeed(
        makeFailedProcess({
          stdout: scripted.stdout,
          stderr: scripted.stderr,
          exitCode: scripted.exitCode,
        }),
      );
    });
    return runSshCommand(
      { alias: "devbox", hostname: "devbox", username: null, port: null },
      {
        ...(input.preHostArgs === undefined ? {} : { preHostArgs: input.preHostArgs }),
        ...(input.remoteCommandArgs === undefined
          ? {}
          : { remoteCommandArgs: input.remoteCommandArgs }),
      },
    ).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.instanceOf(error, SshCommandError);
        return { error, calls };
      }),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  };

  const assertReportedFailure = (input: {
    readonly error: SshCommandError;
    readonly calls: ReadonlyArray<{ program: string; args: ReadonlyArray<string> }>;
    readonly stderr: string;
    readonly exitCode: number;
    readonly message: string;
    readonly probes: number;
  }) => {
    const networked = input.calls.filter(
      (call) => (call.program === "ssh" || call.program === "ssh.exe") && !call.args.includes("-G"),
    );
    assert.equal(networked.length, 1);
    assert.equal(input.calls.filter((call) => call.args.includes("-G")).length, input.probes);
    assert.isTrue(input.calls.every((call) => !call.args.includes("-R")));
    const ssh = networked[0];
    assert.ok(ssh);
    assert.deepEqual(input.error.command, ["ssh", ...ssh.args]);
    assert.equal(input.error.exitCode, input.exitCode);
    assert.equal(input.error.stdout, "");
    assert.equal(input.error.stderr, input.stderr);
    assert.equal(input.error.message, input.message);
  };

  it.effect.each([
    {
      name: "config Match",
      stderr: matchConfigStderr,
      exitCode: 255,
      sentence:
        "SSH could not parse its configuration, so fix the file and line cited below and try again.",
    },
    {
      name: "config Host",
      stderr: hostConfigStderr,
      exitCode: 255,
      sentence:
        "SSH could not parse its configuration, so fix the file and line cited below and try again.",
    },
    {
      name: "authentication rejected",
      stderr: authRejectedStderr,
      exitCode: 255,
      sentence:
        "SSH reached the host but authentication was rejected, so make the key or password this host expects available and try again.",
    },
    {
      name: "unresolved host",
      stderr: resolveStderr,
      exitCode: 255,
      sentence:
        "SSH could not resolve the host name, so check the host name and DNS and try again.",
    },
    {
      name: "connection refused",
      stderr: refusedStderr,
      exitCode: 255,
      sentence:
        "SSH reached an address for the host but the connection was refused, so check that sshd is listening on that port and try again.",
    },
    {
      name: "connection timed out",
      stderr: timedOutStderr,
      exitCode: 255,
      sentence:
        "SSH timed out before a connection was established, so check the network path and firewall to that host and try again.",
    },
    {
      name: "remote disk full",
      stderr: diskFullStderr,
      exitCode: 1,
      sentence:
        "SSH connected, but a remote command failed because the remote disk is full, so free space on the remote host and try again.",
    },
    {
      name: "remote read-only file system",
      stderr: readOnlyStderr,
      exitCode: 1,
      sentence:
        "SSH connected, but a remote command failed because /tmp/ssh-repro-614/ro/newfile on the remote host is read-only, so make that path writable and try again.",
    },
  ])("explains $name without another connection", ({ stderr, exitCode, sentence }) =>
    Effect.gen(function* () {
      const { error, calls } = yield* runScriptedFailure({ stderr, exitCode });
      assertReportedFailure({
        error,
        calls,
        stderr,
        exitCode,
        probes: 0,
        message: `${sentence}\n\n${stderr.trim()}`,
      });
      if (stderr === authRejectedStderr) assert.isTrue(isSshAuthFailure(error));
    }),
  );

  it.effect("leaves unrelated stderr verbatim", () =>
    Effect.gen(function* () {
      const stderr = filePermissionStderr;
      const { error, calls } = yield* runScriptedFailure({ stderr, exitCode: 1 });
      assertReportedFailure({
        error,
        calls,
        stderr,
        exitCode: 1,
        probes: 0,
        message: stderr.trim(),
      });
      assert.isFalse(isSshAuthFailure(error));
    }),
  );

  it.effect("does not name a home directory when the read-only path is absent", () =>
    Effect.gen(function* () {
      const stderr = "Read-only file system\n";
      const { error, calls } = yield* runScriptedFailure({ stderr, exitCode: 1 });
      assertReportedFailure({
        error,
        calls,
        stderr,
        exitCode: 1,
        probes: 0,
        message:
          "SSH connected, but a remote command failed because a remote file system is read-only, so make the path reported below writable and try again.\n\n" +
          stderr.trim(),
      });
      assert.notInclude(error.message, "home directory");
    }),
  );

  it.effect(
    "does not treat a file permission denial on ssh's own status as authentication failure",
    () =>
      Effect.gen(function* () {
        const stderr = filePermissionStderr;
        const { error, calls } = yield* runScriptedFailure({ stderr, exitCode: 255 });
        assertReportedFailure({
          error,
          calls,
          stderr,
          exitCode: 255,
          probes: 0,
          message: stderr.trim(),
        });
        assert.isFalse(isSshAuthFailure(error));
        assert.notInclude(error.message, "authentication was rejected");
      }),
  );

  it.effect.each([
    {
      name: "host key text from a remote command",
      stderr: unknownHostStderr,
      exitCode: 1,
    },
    {
      name: "config text from a remote command",
      stderr: matchConfigStderr,
      exitCode: 1,
    },
    {
      name: "disk-full text on ssh's own failure status",
      stderr: diskFullStderr,
      exitCode: 255,
    },
  ])("does not classify $name", ({ stderr, exitCode }) =>
    Effect.gen(function* () {
      const { error, calls } = yield* runScriptedFailure({ stderr, exitCode });
      assertReportedFailure({
        error,
        calls,
        stderr,
        exitCode,
        probes: 0,
        message: stderr.trim(),
      });
    }),
  );

  it.effect("explains an unknown host, and only /dev/null known_hosts when ssh -G says so", () =>
    Effect.gen(function* () {
      const ordinary = [
        "hostname example.test",
        "port 22",
        "globalknownhostsfile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2",
        "userknownhostsfile /home/ubuntu/.ssh/known_hosts /home/ubuntu/.ssh/known_hosts2",
        "",
      ].join("\n");
      const discarded = [
        "hostname 127.0.0.1",
        "port 2229",
        "globalknownhostsfile /dev/null",
        "userknownhostsfile /dev/null",
        "",
      ].join("\n");
      const run = (probe: string) =>
        runScriptedFailure({
          stderr: unknownHostStderr,
          exitCode: 255,
          preHostArgs: ["-F", "/tmp/ssh-repro-614/bad-match.conf"],
          remoteCommandArgs: ["sh", "-s"],
          respond: (_program, args) =>
            args.includes("-G")
              ? { stdout: probe, stderr: "", exitCode: 0 }
              : { stdout: "", stderr: unknownHostStderr, exitCode: 255 },
        });

      const kept = yield* run(ordinary);
      const keptSentence =
        "SSH could not verify the host key for devbox, so run `ssh devbox` in a terminal, check that the host key fingerprint is the one you expect, and try again.";
      assertReportedFailure({
        error: kept.error,
        calls: kept.calls,
        stderr: unknownHostStderr,
        exitCode: 255,
        probes: 1,
        message: `${keptSentence}\n\n${unknownHostStderr.trim()}`,
      });
      const probe = kept.calls.find((call) => call.args.includes("-G"));
      assert.deepEqual(probe?.args.slice(0, 2), ["-n", "-G"]);
      assert.include(probe?.args.join(" ") ?? "", "-F /tmp/ssh-repro-614/bad-match.conf");
      assert.equal(probe?.args.at(-1), "devbox");
      assert.isFalse(probe?.args.includes("sh"));
      assert.isFalse(kept.calls.some((call) => call.program === "ssh-keygen"));

      const dropped = yield* run(discarded);
      const droppedSentence =
        "SSH treats devbox as an unknown host on every connection because UserKnownHostsFile is /dev/null and accepted host keys are discarded, so point UserKnownHostsFile at a real known_hosts file and try again.";
      assertReportedFailure({
        error: dropped.error,
        calls: dropped.calls,
        stderr: unknownHostStderr,
        exitCode: 255,
        probes: 1,
        message: `${droppedSentence}\n\n${unknownHostStderr.trim()}`,
      });
      assert.notInclude(dropped.error.message, "run `ssh");
    }),
  );

  it.effect.each([
    {
      name: "one hashed known_hosts entry",
      listing: hashedKnownHostListing,
      listingExit: 0,
      fingerprint: hashedFingerprint,
      previous:
        "the previously trusted fingerprint for [127.0.0.1]:2229 is SHA256:qeyLLZVBatHISY8A8IzQSNfkioapKZWvNe633CAIb+k",
      query: "[127.0.0.1]:2229",
      readsFingerprint: true,
    },
    {
      name: "no known_hosts entry",
      listing: "",
      listingExit: 1,
      fingerprint: "",
      previous: "no previously trusted key for [127.0.0.1]:2229 was found in known_hosts",
      query: "[127.0.0.1]:2229",
      readsFingerprint: false,
    },
    {
      name: "two known_hosts entries",
      listing: twoKnownHostListing,
      listingExit: 0,
      fingerprint: "",
      previous:
        "known_hosts has 2 entries for [127.0.0.1]:2229, so no single previous fingerprint was selected",
      query: "[127.0.0.1]:2229",
      readsFingerprint: false,
    },
  ])(
    "explains a changed host key from local known_hosts: $name",
    ({ listing, listingExit, fingerprint, previous, query, readsFingerprint }) =>
      Effect.gen(function* () {
        const probe = [
          "user ubuntu",
          "hostname 127.0.0.1",
          "port 2229",
          "globalknownhostsfile /dev/null",
          "userknownhostsfile /tmp/ssh-repro-614/known_hosts",
          "",
        ].join("\n");
        const { error, calls } = yield* runScriptedFailure({
          stderr: changedHostStderr,
          exitCode: 255,
          respond: (program, args) => {
            if (args.includes("-G")) return { stdout: probe, stderr: "", exitCode: 0 };
            if (program === "ssh-keygen" && args.includes("-F")) {
              return { stdout: listing, stderr: "", exitCode: listingExit };
            }
            if (program === "ssh-keygen" && args.includes("-lf")) {
              return { stdout: fingerprint, stderr: "", exitCode: 0 };
            }
            return { stdout: "", stderr: changedHostStderr, exitCode: 255 };
          },
        });
        const sentence =
          "The host key for devbox has changed; the new fingerprint is SHA256:U//wREyyNOdVYu7umSNdtHua5g6JktsCetn+e3ZhKko, " +
          `${previous}, and the new fingerprint must be confirmed through a trusted channel before you change known_hosts.`;
        assertReportedFailure({
          error,
          calls,
          stderr: changedHostStderr,
          exitCode: 255,
          probes: 1,
          message: `${sentence}\n\n${changedHostStderr.trim()}`,
        });
        assert.notInclude(error.message.split("\n\n")[0] ?? "", "could not verify");
        const lookup = calls.find(
          (call) => call.program === "ssh-keygen" && call.args.includes("-F"),
        );
        assert.deepEqual(lookup?.args, ["-F", query, "-f", "/tmp/ssh-repro-614/known_hosts"]);
        assert.equal(
          calls.some((call) => call.program === "ssh-keygen" && call.args.includes("-lf")),
          readsFingerprint,
        );
      }),
  );

  it.effect("looks up a port-22 host key without the bracket form", () =>
    Effect.gen(function* () {
      const probe = [
        "hostname example.test",
        "port 22",
        "globalknownhostsfile /dev/null",
        "userknownhostsfile /tmp/kh22",
        "",
      ].join("\n");
      const { error, calls } = yield* runScriptedFailure({
        stderr: changedHostStderr,
        exitCode: 255,
        respond: (program, args) => {
          if (args.includes("-G")) return { stdout: probe, stderr: "", exitCode: 0 };
          if (program === "ssh-keygen" && args.includes("-F")) {
            return { stdout: port22Listing, stderr: "", exitCode: 0 };
          }
          if (program === "ssh-keygen" && args.includes("-lf")) {
            return { stdout: port22Fingerprint, stderr: "", exitCode: 0 };
          }
          return { stdout: "", stderr: changedHostStderr, exitCode: 255 };
        },
      });
      assert.include(
        error.message,
        "the previously trusted fingerprint for example.test is SHA256:qeyLLZVBatHISY8A8IzQSNfkioapKZWvNe633CAIb+k",
      );
      assert.deepEqual(
        calls.find((call) => call.program === "ssh-keygen" && call.args.includes("-F"))?.args,
        ["-F", "example.test", "-f", "/tmp/kh22"],
      );
      assert.equal(
        calls.filter((call) => call.program === "ssh" && !call.args.includes("-G")).length,
        1,
      );
    }),
  );

  const changedHostProbe = [
    "user ubuntu",
    "hostname 127.0.0.1",
    "port 2229",
    "globalknownhostsfile /dev/null",
    "userknownhostsfile /tmp/ssh-repro-614/known_hosts",
    "",
  ].join("\n");

  const hangProcess = () =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(123),
      stdout: Stream.never,
      stderr: Stream.never,
      all: Stream.never,
      exitCode: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      stdin: Sink.drain,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });

  it.effect("returns changed-host guidance when the local lookup hangs", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command))
        return Effect.die("expected a standard command");
      return Effect.succeed(
        command.args.map(String).includes("-G")
          ? hangProcess()
          : makeFailedProcess({ stdout: "", stderr: changedHostStderr, exitCode: 255 }),
      );
    });
    return Effect.gen(function* () {
      const fiber = yield* runSshCommand({
        alias: "devbox",
        hostname: "devbox",
        username: null,
        port: null,
      }).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(sshFailureProbeTimeout);
      const error = yield* Fiber.join(fiber);
      assert.instanceOf(error, SshCommandError);
      assert.equal(error.exitCode, 255);
      assert.equal(error.stderr, changedHostStderr);
      assert.include(error.message, "The host key for devbox has changed");
      assert.include(
        error.message,
        "the previous fingerprint was not looked up because the local lookup timed out",
      );
      assert.include(error.message, changedHostStderr.trim());
      assert.notInclude(error.message, "could not be read from local ssh config");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("keeps changed-host guidance when ssh-keygen cannot be started", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command))
        return Effect.die("expected a standard command");
      if (command.command === "ssh-keygen") {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcessSpawner",
            method: "spawn",
            description: "spawn ssh-keygen ENOENT",
          }),
        );
      }
      const args = command.args.map(String);
      return Effect.succeed(
        args.includes("-G")
          ? makeFailedProcess({ stdout: changedHostProbe, stderr: "", exitCode: 0 })
          : makeFailedProcess({ stdout: "", stderr: changedHostStderr, exitCode: 255 }),
      );
    });
    return runSshCommand({
      alias: "devbox",
      hostname: "devbox",
      username: null,
      port: null,
    }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.instanceOf(error, SshCommandError);
        assert.equal(error.exitCode, 255);
        assert.equal(error.stderr, changedHostStderr);
        assert.include(error.message, "The host key for devbox has changed");
        assert.include(
          error.message,
          "the new fingerprint is SHA256:U//wREyyNOdVYu7umSNdtHua5g6JktsCetn+e3ZhKko",
        );
        assert.include(
          error.message,
          "the previous fingerprint was not looked up because ssh-keygen is not available",
        );
        assert.include(error.message, changedHostStderr.trim());
        assert.notInclude(error.message, "could not be read from local ssh config");
      }),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });
});
