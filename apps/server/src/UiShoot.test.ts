import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthClientSession, UiShootPlan } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as UiShoot from "./UiShoot.ts";

// File times in seconds, against a test clock at 48 hours: one folder is 48 hours old, the other 1.
const OLD = 0;
const RECENT = 47 * 3600;
const APP = "http://127.0.0.1:4100";
const PNG = Buffer.from("png").toString("base64");

const asSession = (sessionId: string, subject: string) =>
  ({ sessionId, subject }) as unknown as AuthClientSession;

/** An auth service that records what the run issued and revoked. */
const makeAuth = (log: Array<string>) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    createPairingLink: (input) =>
      Effect.sync(() => {
        log.push(`create ${input?.subject}`);
        return {
          id: "link-1",
          credential: "secret-credential",
          scopes: input?.scopes ?? [],
          subject: input?.subject ?? "",
          createdAt: DateTime.makeUnsafe(0),
          expiresAt: DateTime.makeUnsafe(0),
        };
      }),
    revokePairingLink: (id) => Effect.sync(() => (log.push(`revoke link ${id}`), true)),
    listSessions: () =>
      Effect.succeed([
        asSession("other", "someone-else"),
        asSession("ours", log.find((line) => line.startsWith("create "))!.slice(7)),
      ]),
    revokeSession: (id) => Effect.sync(() => (log.push(`revoke session ${id}`), true)),
  });

interface Script {
  /** Pages whose open fails, by path. */
  readonly failing?: ReadonlySet<string>;
  readonly consoleFor?: (url: string) => ReadonlyArray<{ level: string; text: string }>;
  readonly leavePairing?: boolean;
  readonly launch?: "fails";
}

const makeLaunch = (opened: Array<string>, script: Script = {}): UiShoot.LaunchBrowser =>
  script.launch === "fails"
    ? Effect.fail({ message: "the browser could not be started" })
    : Effect.succeed({
        openPage: (width, height, colorScheme) =>
          Effect.sync(() => {
            let current = "";
            let messages: ReadonlyArray<{ level: string; text: string }> = [];
            return {
              open: (url: string) => {
                opened.push(`${width}x${height} ${colorScheme} ${url}`);
                current = url;
                messages = script.consoleFor?.(url) ?? [];
                return script.failing?.has(new URL(url).pathname)
                  ? Effect.fail({ message: "the page could not be opened" })
                  : Effect.void;
              },
              waitFor: () => Effect.void,
              pollUntil: (_expression: string, reason: string) =>
                current.includes("/pair") && script.leavePairing === false
                  ? Effect.fail({ message: reason })
                  : Effect.void,
              screenshot: () => Effect.succeed(PNG),
              takeConsoleMessages: () => {
                const taken = messages;
                messages = [];
                return taken;
              },
              close: Effect.void,
            };
          }),
      });

const plan: UiShootPlan = {
  paths: ["/usage", "/settings/general"],
  widths: [1440, 390],
  colorSchemes: ["light", "dark"],
};

const run = (script: Script, shootPlan: UiShootPlan = plan) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ui-shoot-" });
    const log: Array<string> = [];
    const opened: Array<string> = [];
    const shooter = yield* UiShoot.make({
      appUrl: APP,
      baseDir: directory,
      launch: makeLaunch(opened, script),
    }).pipe(Effect.provide(makeAuth(log)));
    const outDir = path.join(directory, "out");
    const result = yield* Effect.result(shooter.shoot(shootPlan, outDir));
    return { fs, path, directory, outDir, log, opened, result, shooter };
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("expands pages × widths × color schemes into distinct, safe file names", () =>
  Effect.sync(() => {
    const shots = UiShoot.expandPlan(plan);
    expect(shots.map((shot) => [shot.path, shot.width, shot.colorScheme])).toEqual([
      ["/usage", 1440, "light"],
      ["/usage", 1440, "dark"],
      ["/usage", 390, "light"],
      ["/usage", 390, "dark"],
      ["/settings/general", 1440, "light"],
      ["/settings/general", 1440, "dark"],
      ["/settings/general", 390, "light"],
      ["/settings/general", 390, "dark"],
    ]);
    expect(shots[0]).toMatchObject({ height: 900, file: "01-usage-1440-light.png" });

    const odd = UiShoot.expandPlan({
      paths: ["/", "/", "/a/b?x=1#h", "/../etc"],
      widths: [800, 800],
      colorSchemes: ["dark", "dark"],
    });
    expect(odd.map((shot) => shot.file)).toEqual([
      "01-home-800-dark.png",
      "02-home-800-dark.png",
      "03-a-b-x-1-h-800-dark.png",
      "04-..-etc-800-dark.png",
    ]);
    expect(new Set(odd.map((shot) => shot.file)).size).toBe(odd.length);
    expect(odd.every((shot) => !/[/\\]/.test(shot.file))).toBe(true);
  }),
);

it.effect("signs in with its own link, shoots every page in the app, and writes the manifest", () =>
  Effect.gen(function* () {
    const { fs, path, outDir, log, opened, result } = yield* run({
      consoleFor: (url) =>
        url.endsWith("/usage")
          ? [
              { level: "log", text: "hello" },
              { level: "error", text: "boom" },
              { level: "warning", text: "careful" },
            ]
          : [],
    });
    if (result._tag !== "Success") return expect.fail(String(result.failure));
    const manifest = result.success;
    expect(manifest.shots).toHaveLength(8);
    expect(manifest.shots[0]).toMatchObject({
      path: "/usage",
      width: 1440,
      colorScheme: "light",
      file: "01-usage-1440-light.png",
      console: [
        { level: "error", text: "boom" },
        { level: "warning", text: "careful" },
      ],
    });
    expect(manifest.shots.at(-1)).toMatchObject({ path: "/settings/general", console: [] });
    for (const shot of manifest.shots) {
      expect(yield* fs.exists(path.join(outDir, shot.file))).toBe(true);
    }
    const written = JSON.parse(yield* fs.readFileString(path.join(outDir, "manifest.json")));
    expect(written).toEqual(manifest);

    // The first page is the sign-in; every shot stays on the app's own origin.
    const urls = opened.map((line) => line.split(" ")[2]!);
    expect(urls[0]).toBe(`${APP}/pair#token=secret-credential`);
    expect(urls.slice(1).every((url) => new URL(url).origin === APP)).toBe(true);
    expect(urls.filter((url) => url.endsWith("/usage"))).toHaveLength(4);
    expect(opened).toContain(`390x900 dark ${APP}/settings/general`);

    // The link and the session it made end with the run; another client's session stays.
    expect(log.filter((line) => line.startsWith("revoke"))).toEqual([
      "revoke link link-1",
      "revoke session ours",
    ]);
  }),
);

it.effect("reports a page that cannot be captured and still shoots the rest", () =>
  Effect.gen(function* () {
    const { outDir, fs, path, result } = yield* run({ failing: new Set(["/usage"]) });
    if (result._tag !== "Success") return expect.fail(String(result.failure));
    const [usage, settings] = [
      result.success.shots.filter((shot) => shot.path === "/usage"),
      result.success.shots.filter((shot) => shot.path === "/settings/general"),
    ];
    expect(usage.every((shot) => shot.error === "the page could not be opened")).toBe(true);
    expect(settings.every((shot) => shot.error === undefined)).toBe(true);
    expect(yield* fs.exists(path.join(outDir, settings[0]!.file))).toBe(true);
  }),
);

it.effect("fails when the app does not accept the sign-in, and still revokes what it issued", () =>
  Effect.gen(function* () {
    const { log, opened, result } = yield* run({ leavePairing: false });
    if (result._tag !== "Failure") return expect.fail("expected the run to fail");
    expect(result.failure.reason).toBe("the app did not accept the command's sign-in");
    // Nothing past the sign-in page was opened.
    expect(opened).toHaveLength(1);
    expect(log.filter((line) => line.startsWith("revoke"))).toEqual([
      "revoke link link-1",
      "revoke session ours",
    ]);
  }),
);

it.effect("fails with the browser's own reason when it cannot start, issuing nothing", () =>
  Effect.gen(function* () {
    const { log, result } = yield* run({ launch: "fails" });
    if (result._tag !== "Failure") return expect.fail("expected the run to fail");
    expect(result.failure.reason).toBe("the browser could not be started");
    expect(log).toEqual([]);
  }),
);

it.effect("keeps a day of runs in the T3 home and removes older ones", () =>
  Effect.gen(function* () {
    const { fs, path, directory, shooter } = yield* run({});
    const root = path.join(directory, "ui-shots");
    yield* fs.makeDirectory(path.join(root, "old"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "recent"), { recursive: true });
    yield* fs.utimes(path.join(root, "old"), OLD, OLD);
    yield* fs.utimes(path.join(root, "recent"), RECENT, RECENT);
    yield* TestClock.adjust("48 hours");
    const fresh = yield* shooter.newRunDirectory();
    expect(yield* fs.exists(path.join(root, "old"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "recent"))).toBe(true);
    expect(path.dirname(fresh)).toBe(root);
  }),
);
