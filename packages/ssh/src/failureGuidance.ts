import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const encoder = new TextEncoder();

const SAFE_SHELL_ARG = /^[\w@%+=:,./-]+$/u;

// OpenSSH's own failures are exit 255. Any other status belongs to the remote command.
const SSH_FAILURE_EXIT_CODE = 255;
// The failed ssh already waited up to its own budget. A hung local lookup must not keep that wait going.
export const sshFailureProbeTimeout = Duration.seconds(3);

const CONFIG_PARSE_PATTERN =
  /bad configuration options\b|Bad configuration option\b|Bad Match condition\b/u;
// File-permission "Permission denied" has no auth-method list, so it does not match.
const AUTH_REJECTED_PATTERN =
  /Permission denied \([^)\r\n]*\b(?:publickey|password|keyboard-interactive)\b[^)\r\n]*\)/u;
const RESOLVE_PATTERN = /^ssh: Could not resolve hostname \S+/mu;
const REFUSED_PATTERN = /^ssh: connect to host \S+ port \d+: Connection refused\b/mu;
const TIMED_OUT_PATTERN = /^ssh: connect to host \S+ port \d+: Connection timed out\b/mu;
const NEW_FINGERPRINT_PATTERN =
  /The fingerprint for the \S+ key sent by the remote host is\r?\n(SHA256:\S+)/u;
const KNOWN_HOST_FOUND_PATTERN = /^# Host .+ found: line \d+\s*$/u;

type SshFailureKind =
  | "changed"
  | "unknown"
  | "config"
  | "auth"
  | "resolve"
  | "refused"
  | "timeout"
  | "disk"
  | "readonly";

export interface ExplainSshFailureInput {
  readonly sshCommand: string;
  readonly sshArgs: ReadonlyArray<string>;
  readonly hostSpec: string;
  readonly port: number | null;
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly fallbackMessage: string;
  /** Command failures can surface stdout. Tunnel exits only have stderr. */
  readonly useStdoutFallback: boolean;
}

interface CapturedOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

type ProbeCapture =
  | { readonly _tag: "Exited"; readonly output: CapturedOutput }
  | { readonly _tag: "Unavailable" }
  | { readonly _tag: "TimedOut" };

type ConfigProbe =
  | { readonly _tag: "Ready"; readonly values: Map<string, string> }
  | { readonly _tag: "Unreadable" }
  | { readonly _tag: "Unavailable"; readonly tool: "ssh" | "ssh-keygen" }
  | { readonly _tag: "TimedOut" };

interface KnownHostListing {
  readonly count: number;
  readonly keyLine: string | null;
}

// Changed-key text outranks the verification line that banner also prints.
// Config, auth, then network: a later class is reported only when an earlier one is absent.
function classifySshFailure(exitCode: number, stderr: string): SshFailureKind | null {
  if (exitCode === SSH_FAILURE_EXIT_CODE) {
    if (stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED")) return "changed";
    if (stderr.includes("Host key verification failed")) return "unknown";
    if (CONFIG_PARSE_PATTERN.test(stderr)) return "config";
    if (AUTH_REJECTED_PATTERN.test(stderr)) return "auth";
    const networks: Array<Extract<SshFailureKind, "resolve" | "refused" | "timeout">> = [];
    if (RESOLVE_PATTERN.test(stderr)) networks.push("resolve");
    if (REFUSED_PATTERN.test(stderr)) networks.push("refused");
    if (TIMED_OUT_PATTERN.test(stderr)) networks.push("timeout");
    return networks.length === 1 ? (networks[0] ?? null) : null;
  }
  if (exitCode === 0) return null;
  const diskFull = stderr.includes("No space left on device");
  const readOnly = stderr.includes("Read-only file system");
  if (diskFull === readOnly) return null;
  return diskFull ? "disk" : "readonly";
}

function plainFailureMessage(input: ExplainSshFailureInput): string {
  const stderr = input.stderr.trim();
  if (stderr.length > 0) return stderr;
  if (input.useStdoutFallback) {
    const stdout = input.stdout.trim();
    if (stdout.length > 0) return stdout;
  }
  return input.fallbackMessage;
}

function withOriginalStderr(sentence: string, stderr: string): string {
  return `${sentence}\n\n${stderr.trim()}`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// cmd.exe and PowerShell both read double quotes, but not POSIX single quotes.
function terminalArg(value: string, platform: NodeJS.Platform): string {
  if (SAFE_SHELL_ARG.test(value)) return value;
  return platform === "win32" ? `"${value}"` : shellSingleQuote(value);
}

function manualSshCommand(
  hostSpec: string,
  port: number | null,
  platform: NodeJS.Platform,
): string {
  return [
    "ssh",
    ...(port !== null ? ["-p", String(port)] : []),
    ...(hostSpec.startsWith("-") ? ["--"] : []),
    hostSpec,
  ]
    .map((arg) => terminalArg(arg, platform))
    .join(" ");
}

function sshKeygenCommand(platform: NodeJS.Platform): string {
  return platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen";
}

function configProbeArgs(sshArgs: ReadonlyArray<string>): ReadonlyArray<string> | null {
  const separator = sshArgs.indexOf("--");
  if (separator < 0) return null;
  const hostSpec = sshArgs[separator + 1];
  if (hostSpec === undefined || hostSpec.length === 0) return null;
  return ["-n", "-G", ...sshArgs.slice(0, separator), "--", hostSpec];
}

function parseConfigValues(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const [key, ...rest] = trimmed.split(/\s+/u);
    if (!key || rest.length === 0 || values.has(key)) continue;
    values.set(key, rest.join(" "));
  }
  return values;
}

function configList(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  return value.split(/\s+/u).filter((entry) => entry.length > 0);
}

function knownHostsQuery(hostname: string, port: number): string {
  return port === 22 ? hostname : `[${hostname}]:${port}`;
}

function newFingerprint(stderr: string): string | null {
  const match = NEW_FINGERPRINT_PATTERN.exec(stderr);
  const fingerprint = match?.[1];
  if (fingerprint === undefined) return null;
  return fingerprint.replace(/\.$/u, "");
}

function parseKnownHostListing(stdout: string): KnownHostListing {
  const lines = stdout.split(/\r?\n/u);
  let count = 0;
  let keyLine: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    if (!KNOWN_HOST_FOUND_PATTERN.test(lines[index] ?? "")) continue;
    count += 1;
    const next = lines[index + 1];
    if (next !== undefined && next.trim().length > 0 && !next.startsWith("#")) {
      keyLine = next.trimEnd();
    }
  }
  return { count, keyLine };
}

const runCaptured = (
  command: string,
  args: ReadonlyArray<string>,
  stdin?: string,
): Effect.Effect<ProbeCapture, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          stdin: {
            stream: stdin === undefined ? Stream.empty : Stream.make(encoder.encode(stdin)),
            endOnDone: true,
          },
        }),
      );
      const stdout: string[] = [];
      const stderr: string[] = [];
      const [exitCode] = yield* Effect.all(
        [
          child.exitCode.pipe(Effect.map(Number)),
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                stdout.push(chunk);
              }),
            ),
          ),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                stderr.push(chunk);
              }),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
    }),
  ).pipe(
    Effect.timeout(sshFailureProbeTimeout),
    Effect.match({
      onFailure: (error) =>
        Cause.isTimeoutError(error)
          ? { _tag: "TimedOut" as const }
          : { _tag: "Unavailable" as const },
      onSuccess: (output) => ({ _tag: "Exited" as const, output }),
    }),
  );

const readConfigProbe = Effect.fn("ssh/failureGuidance.readConfigProbe")(function* (
  input: ExplainSshFailureInput,
): Effect.fn.Return<ConfigProbe, never, ChildProcessSpawner.ChildProcessSpawner> {
  const args = configProbeArgs(input.sshArgs);
  if (args === null) return { _tag: "Unreadable" };
  const captured = yield* runCaptured(input.sshCommand, args);
  if (captured._tag === "TimedOut") return { _tag: "TimedOut" };
  if (captured._tag === "Unavailable") return { _tag: "Unavailable", tool: "ssh" };
  if (captured.output.exitCode !== 0) return { _tag: "Unreadable" };
  return { _tag: "Ready", values: parseConfigValues(captured.output.stdout) };
});

function previousLookupClause(probe: Exclude<ConfigProbe, { _tag: "Ready" }>): string {
  switch (probe._tag) {
    case "TimedOut":
      return "the previous fingerprint was not looked up because the local lookup timed out";
    case "Unavailable":
      return probe.tool === "ssh-keygen"
        ? "the previous fingerprint was not looked up because ssh-keygen is not available"
        : "the previous fingerprint was not looked up because the local ssh lookup tool is not available";
    case "Unreadable":
      return "the previous fingerprint was not looked up because the resolved host could not be read from local ssh config";
  }
}

function readOnlyPath(stderr: string): string | null {
  const match = /(?:^|[\s:])(\/[^\s:]+): Read-only file system/mu.exec(stderr);
  return match?.[1] ?? null;
}

function changedHostKeySentence(hostSpec: string, stderr: string, previous: string): string {
  const fingerprint = newFingerprint(stderr);
  const newClause =
    fingerprint === null
      ? "the new fingerprint was not in the ssh output"
      : `the new fingerprint is ${fingerprint}`;
  return `The host key for ${hostSpec} has changed; ${newClause}, ${previous}, and the new fingerprint must be confirmed through a trusted channel before you change known_hosts.`;
}

const previousFingerprintClause = Effect.fn("ssh/failureGuidance.previousFingerprintClause")(
  function* (input: ExplainSshFailureInput) {
    const config = yield* readConfigProbe(input);
    if (config._tag !== "Ready") return previousLookupClause(config);
    const hostname = config.values.get("hostname");
    const port = Number.parseInt(config.values.get("port") ?? "", 10);
    if (hostname === undefined || hostname.length === 0 || !Number.isInteger(port)) {
      return previousLookupClause({ _tag: "Unreadable" });
    }
    const query = knownHostsQuery(hostname, port);
    const files = [
      ...configList(config.values.get("userknownhostsfile")),
      ...configList(config.values.get("globalknownhostsfile")),
    ].filter((file) => file !== "/dev/null");
    const platform = yield* HostProcess.Platform;
    const keygen = sshKeygenCommand(platform);
    let total = 0;
    let soleKey: string | null = null;
    for (const file of files) {
      const listed = yield* runCaptured(keygen, ["-F", query, "-f", file]);
      if (listed._tag !== "Exited") {
        return previousLookupClause(
          listed._tag === "TimedOut"
            ? { _tag: "TimedOut" }
            : { _tag: "Unavailable", tool: "ssh-keygen" },
        );
      }
      const parsed = parseKnownHostListing(listed.output.stdout);
      if (parsed.count === 1 && total === 0) soleKey = parsed.keyLine;
      total += parsed.count;
    }
    if (total === 0) return `no previously trusted key for ${query} was found in known_hosts`;
    if (total !== 1) {
      return `known_hosts has ${total} entries for ${query}, so no single previous fingerprint was selected`;
    }
    if (soleKey === null) {
      return `a known_hosts entry for ${query} was found but its fingerprint could not be read`;
    }
    const fingerprinted = yield* runCaptured(keygen, ["-lf", "-"], `${soleKey}\n`);
    if (fingerprinted._tag !== "Exited") {
      return previousLookupClause(
        fingerprinted._tag === "TimedOut"
          ? { _tag: "TimedOut" }
          : { _tag: "Unavailable", tool: "ssh-keygen" },
      );
    }
    const previous = /SHA256:\S+/u.exec(fingerprinted.output.stdout)?.[0];
    if (fingerprinted.output.exitCode !== 0 || previous === undefined) {
      return `a known_hosts entry for ${query} was found but its fingerprint could not be read`;
    }
    return `the previously trusted fingerprint for ${query} is ${previous}`;
  },
);

const explainClassified = Effect.fn("ssh/failureGuidance.explainClassified")(function* (
  input: ExplainSshFailureInput,
  kind: SshFailureKind,
) {
  const platform = yield* HostProcess.Platform;
  switch (kind) {
    case "changed":
      return changedHostKeySentence(
        input.hostSpec,
        input.stderr,
        yield* previousFingerprintClause(input),
      );
    case "unknown": {
      // Same stderr as a normal unknown host. Only ssh -G shows /dev/null, and -G does not connect.
      const config = yield* readConfigProbe(input);
      const files =
        config._tag === "Ready" ? configList(config.values.get("userknownhostsfile")) : [];
      if (files.length > 0 && files.every((file) => file === "/dev/null")) {
        return `SSH treats ${input.hostSpec} as an unknown host on every connection because UserKnownHostsFile is /dev/null and accepted host keys are discarded, so point UserKnownHostsFile at a real known_hosts file and try again.`;
      }
      const command = manualSshCommand(input.hostSpec, input.port, platform);
      return `SSH could not verify the host key for ${input.hostSpec}, so run \`${command}\` in a terminal, check that the host key fingerprint is the one you expect, and try again.`;
    }
    case "config":
      return "SSH could not parse its configuration, so fix the file and line cited below and try again.";
    case "auth":
      return "SSH reached the host but authentication was rejected, so make the key or password this host expects available and try again.";
    case "resolve":
      return "SSH could not resolve the host name, so check the host name and DNS and try again.";
    case "refused":
      return "SSH reached an address for the host but the connection was refused, so check that sshd is listening on that port and try again.";
    case "timeout":
      return "SSH timed out before a connection was established, so check the network path and firewall to that host and try again.";
    case "disk":
      return "SSH connected, but a remote command failed because the remote disk is full, so free space on the remote host and try again.";
    case "readonly": {
      const path = readOnlyPath(input.stderr);
      return path === null
        ? "SSH connected, but a remote command failed because a remote file system is read-only, so make the path reported below writable and try again."
        : `SSH connected, but a remote command failed because ${path} on the remote host is read-only, so make that path writable and try again.`;
    }
  }
});

export const explainSshFailure = Effect.fn("ssh/failureGuidance.explainSshFailure")(function* (
  input: ExplainSshFailureInput,
): Effect.fn.Return<string, never, ChildProcessSpawner.ChildProcessSpawner> {
  const kind = classifySshFailure(input.exitCode, input.stderr);
  if (kind === null) return plainFailureMessage(input);
  return withOriginalStderr(yield* explainClassified(input, kind), input.stderr);
});
