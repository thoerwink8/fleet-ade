// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";

import { classifyChange, defaultWatchMode } from "./devWatch.ts";

const SERVER_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../..");
const SERVER_PACKAGE = JSON.parse(
  NodeFS.readFileSync(NodePath.join(SERVER_ROOT, "package.json"), "utf8"),
) as { readonly scripts: { readonly dev: string } };

// A fixed whole-second time keeps mtime exact when a test later rewrites only the access time.
// A different fixed time for access-only rewrites.
const ACCESSED = new Date("2024-06-07T08:09:10.000Z");
const FIXED = new Date("2024-01-02T03:04:05.000Z");

/** The `dev` script of apps/server/package.json, split into the arguments handed to `node`. */
function devCommandArgs(): ReadonlyArray<string> {
  const words = SERVER_PACKAGE.scripts.dev.split(" ");
  expect(words[0]).toBe("node");
  return words.slice(1);
}

interface Fixture {
  readonly root: string;
  readonly serverRoot: string;
  path(...parts: ReadonlyArray<string>): string;
}

/**
 * Lays out `apps/server/{src,package.json}` and `packages/p` like the real checkout. The child
 * entry prints how it was started and exits when its stdin closes, so nothing outlives a test.
 */
function makeFixture(): Fixture {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dev-watch-"));
  const serverRoot = NodePath.join(root, "apps", "server");
  NodeFS.mkdirSync(NodePath.join(serverRoot, "src"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "packages", "p"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(serverRoot, "src", "main.mjs"),
    [
      'import * as fs from "node:fs";',
      `const counter = ${JSON.stringify(NodePath.join(root, "starts.txt"))};`,
      'const n = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;',
      "fs.writeFileSync(counter, String(n));",
      "console.log(`child-start ${n} watch-report=${process.env.WATCH_REPORT_DEPENDENCIES ?? 'none'}`);",
      'process.stdin.on("end", () => process.exit(0));',
      "process.stdin.resume();",
    ].join("\n"),
  );
  for (const file of [
    NodePath.join(serverRoot, "src", "a.txt"),
    NodePath.join(serverRoot, "src", "b.txt"),
    NodePath.join(serverRoot, "package.json"),
    NodePath.join(root, "packages", "p", "x.txt"),
  ]) {
    NodeFS.writeFileSync(file, "one");
    NodeFS.utimesSync(file, FIXED, FIXED);
  }
  NodeFS.utimesSync(NodePath.join(root, "packages", "p"), FIXED, FIXED);
  return {
    root,
    serverRoot,
    path: (...parts) => NodePath.join(serverRoot, ...parts),
  };
}

/** Runs the dev command from package.json against the fixture and exposes its output lines. */
async function withDevWatch(
  extraArgs: ReadonlyArray<string>,
  run: (watch: {
    readonly fixture: Fixture;
    readonly seen: ReadonlyArray<string>;
    waitFor(prefix: string): Promise<string>;
  }) => Promise<void>,
  prepare: (fixture: Fixture) => void = () => {},
): Promise<void> {
  const fixture = makeFixture();
  prepare(fixture);
  const supervisor = NodeChildProcess.spawn(
    process.execPath,
    [
      ...devCommandArgs(),
      "--server-root",
      fixture.serverRoot,
      "--entry",
      "src/main.mjs",
      ...extraArgs,
    ],
    { cwd: SERVER_ROOT, stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = NodeReadline.createInterface({ input: supervisor.stdout })[Symbol.asyncIterator]();
  const seen: Array<string> = [];
  try {
    await run({
      fixture,
      seen,
      waitFor: async (prefix) => {
        for (;;) {
          const next = await lines.next();
          if (next.done) throw new Error(`dev watch ended before "${prefix}"; saw ${seen}`);
          seen.push(next.value);
          if (next.value.startsWith(prefix)) return next.value;
        }
      },
    });
  } finally {
    const exited = new Promise((resolve) => supervisor.once("exit", resolve));
    supervisor.stdin.end();
    supervisor.kill();
    await exited;
    // The server child leaves when its stdin closes; Windows keeps the directory locked until then.
    NodeFS.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

// Only Windows reports an access-time change of a directory itself; the inotify-based watcher
// on Linux rescans a directory on such events without emitting one.
function directoryTouches(fixture: Fixture): ReadonlyArray<string> {
  return HostProcess.Platform.defaultValue() === "win32"
    ? [NodePath.join(fixture.root, "packages", "p")]
    : [];
}

function touchAccessOnly(path: string): void {
  NodeFS.utimesSync(path, ACCESSED, NodeFS.statSync(path).mtime);
}

describe("dev watch", () => {
  it("uses the filtering watcher on Windows and the unchanged node --watch elsewhere", () => {
    expect(defaultWatchMode("win32")).toBe("filtered");
    expect(defaultWatchMode("linux")).toBe("native");
    expect(defaultWatchMode("darwin")).toBe("native");
  });

  it("starts the server the way this platform's default mode says", async () => {
    await withDevWatch([], async ({ waitFor }) => {
      // node --watch tells its child so through this variable; the filtering watcher does not.
      const expected = HostProcess.Platform.defaultValue() === "win32" ? "none" : "1";
      await waitFor(`child-start 1 watch-report=${expected}`);
    });
  });

  it("classifies an unchanged mtime and size as access-only", () => {
    const stamp = { mtimeMs: 10, size: 3 };
    expect(classifyChange(stamp, { ...stamp })).toBe("access-only");
    expect(classifyChange(stamp, { ...stamp, mtimeMs: 11 })).toBe("modified");
    expect(classifyChange(stamp, { ...stamp, size: 4 })).toBe("modified");
    expect(classifyChange(undefined, stamp)).toBe("created");
    expect(classifyChange(stamp, undefined)).toBe("deleted");
  });

  it("does not restart on access-only changes anywhere it watches, then still restarts on an edit", async () => {
    await withDevWatch(["--mode", "filtered"], async ({ fixture, seen, waitFor }) => {
      await waitFor("child-start 1");
      // A file and a directory under each watched root, plus the watched package.json.
      for (const path of [
        fixture.path("src", "a.txt"),
        NodePath.join(fixture.root, "packages", "p", "x.txt"),
        ...directoryTouches(fixture),
        fixture.path("package.json"),
      ]) {
        touchAccessOnly(path);
        await waitFor(`Ignored access-only change in '${path}'`);
      }
      expect(seen.some((line) => line.startsWith("Restarting"))).toBe(false);
      NodeFS.writeFileSync(fixture.path("src", "b.txt"), "two");
      await waitFor("child-start 2");
      expect(seen.filter((line) => line.startsWith("Restarting"))).toEqual([
        "Restarting 'src/main.mjs'",
      ]);
      expect(seen.filter((line) => line.startsWith("Change detected"))).toEqual([
        `Change detected in '${fixture.path("src", "b.txt")}'`,
      ]);
    });
  });

  it("does not restart when a burst of access-only changes overflows the OS event buffer", async () => {
    // Enough files that Windows drops the names and reports a bare "something changed".
    const burst = (fixture: Fixture) =>
      Array.from({ length: 600 }, (_, index) => fixture.path("src", `burst-${index}.txt`));
    await withDevWatch(
      ["--mode", "filtered"],
      async ({ fixture, seen, waitFor }) => {
        await waitFor("child-start 1");
        for (const name of burst(fixture)) touchAccessOnly(name);
        NodeFS.writeFileSync(fixture.path("src", "a.txt"), "two!");
        await waitFor("child-start 2");
        expect(seen.filter((line) => line.startsWith("Restarting"))).toHaveLength(1);
        expect(seen.filter((line) => line.startsWith("Change detected"))).toEqual([
          `Change detected in '${fixture.path("src", "a.txt")}'`,
        ]);
      },
      (fixture) => {
        for (const name of burst(fixture)) {
          NodeFS.writeFileSync(name, "x");
          NodeFS.utimesSync(name, FIXED, FIXED);
        }
      },
    );
  });

  it.each([
    {
      name: "a content edit",
      change: (fixture: Fixture) => NodeFS.writeFileSync(fixture.path("src", "a.txt"), "two!"),
    },
    {
      name: "an mtime-only touch",
      change: (fixture: Fixture) =>
        NodeFS.utimesSync(fixture.path("src", "a.txt"), ACCESSED, ACCESSED),
    },
    {
      name: "a new file",
      change: (fixture: Fixture) => NodeFS.writeFileSync(fixture.path("src", "new.txt"), "x"),
    },
    {
      name: "a deleted file",
      change: (fixture: Fixture) => NodeFS.rmSync(fixture.path("src", "a.txt")),
    },
    {
      name: "a change under packages",
      change: (fixture: Fixture) =>
        NodeFS.writeFileSync(NodePath.join(fixture.root, "packages", "p", "x.txt"), "two!"),
    },
    {
      name: "a package.json edit",
      change: (fixture: Fixture) => NodeFS.writeFileSync(fixture.path("package.json"), "two!"),
    },
  ])("restarts once on $name", async ({ change }) => {
    await withDevWatch(["--mode", "filtered"], async ({ fixture, seen, waitFor }) => {
      await waitFor("child-start 1");
      change(fixture);
      await waitFor("child-start 2");
      expect(seen.filter((line) => line.startsWith("Restarting"))).toHaveLength(1);
    });
  });

  it("keeps node --watch's own restart on a content edit in native mode", async () => {
    await withDevWatch(["--mode", "native"], async ({ fixture, waitFor }) => {
      await waitFor("child-start 1");
      NodeFS.writeFileSync(fixture.path("src", "a.txt"), "two!");
      await waitFor("child-start 2");
      NodeFS.writeFileSync(NodePath.join(fixture.root, "packages", "p", "x.txt"), "two!");
      await waitFor("child-start 3");
    });
  });
});
