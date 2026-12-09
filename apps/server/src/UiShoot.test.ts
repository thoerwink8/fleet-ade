import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthClientSession, UiShootPlan } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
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

const HOUR = 3_600_000;

const asSession = (sessionId: string, subject: string, issuedAt = 0) =>
  ({ sessionId, subject, issuedAt: DateTime.makeUnsafe(issuedAt) }) as unknown as AuthClientSession;

/** An auth service that records what the run issued and revoked. */
const makeAuth = (log: Array<string>, others: ReadonlyArray<AuthClientSession>) =>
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
      Effect.sync(() => {
        const created = log.find((line) => line.startsWith("create "));
        return [
          asSession("other", "someone-else"),
          ...others,
          ...(created === undefined ? [] : [asSession("ours", created.slice(7))]),
        ];
      }),
    revokeSession: (id) => Effect.sync(() => (log.push(`revoke session ${id}`), true)),
  });

interface Script {
  /** Pages whose open fails, by path. */
  readonly failing?: ReadonlySet<string>;
  readonly consoleFor?: (url: string) => ReadonlyArray<{ level: string; text: string }>;
  readonly leavePairing?: boolean;
  readonly launch?: "fails";
  /** Pages whose open never answers, by path; `reached` is set when one is opened. */
  readonly hang?: ReadonlySet<string>;
  readonly reached?: Deferred.Deferred<void>;
  /** Sessions already in the store besides this run's own. */
  readonly sessions?: ReadonlyArray<AuthClientSession>;
}

let pageCount = 0;
const makeLaunch = (
  opened: Array<string>,
  closes: Array<number>,
  script: Script = {},
): UiShoot.LaunchBrowser =>
  script.launch === "fails"
    ? Effect.fail({ message: "the browser could not be started" })
    : Effect.succeed({
        openPage: (width, height, colorScheme) =>
          Effect.sync(() => {
            const id = ++pageCount;
            let current = "";
            let messages: ReadonlyArray<{ level: string; text: string }> = [];
            return {
              open: (url: string) => {
                opened.push(`${width}x${height} ${colorScheme} ${url}`);
                current = url;
                messages = script.consoleFor?.(url) ?? [];
                const pathname = new URL(url).pathname;
                if (script.hang?.has(pathname))
                  return (
                    script.reached ? Deferred.succeed(script.reached, undefined) : Effect.void
                  ).pipe(Effect.andThen(Effect.never));
                return script.failing?.has(pathname)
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
              close: Effect.sync(() => void closes.push(id)),
            };
          }),
      });

const plan: UiShootPlan = {
  paths: ["/usage", "/settings/general"],
  widths: [1440, 390],
  colorSchemes: ["light", "dark"],
};

const setup = (script: Script) =>
  Effect.gen(function* () {
    pageCount = 0;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ui-shoot-" });
    const log: Array<string> = [];
    const opened: Array<string> = [];
    const closes: Array<number> = [];
    const shooter = yield* UiShoot.make({
      appUrl: APP,
      baseDir: directory,
      launch: makeLaunch(opened, closes, script),
    }).pipe(Effect.provide(makeAuth(log, script.sessions ?? [])));
    return {
      fs,
      path,
      directory,
      outDir: path.join(directory, "out"),
      log,
      opened,
      closes,
      shooter,
    };
  }).pipe(Effect.provide(NodeServices.layer));

const run = (script: Script, shootPlan: UiShootPlan = plan) =>
  Effect.gen(function* () {
    const state = yield* setup(script);
    const result = yield* Effect.result(state.shooter.shoot(shootPlan, state.outDir));
    return { ...state, result };
  });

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
    const { fs, path, outDir, log, opened, closes, result } = yield* run({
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

    // The sign-in window and the four windows of the shots are all closed.
    expect([...closes].sort()).toEqual([1, 2, 3, 4, 5]);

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

it.effect("keeps a day of runs in the T3 home and removes older ones, and nothing else", () =>
  Effect.gen(function* () {
    const { fs, path, directory, shooter } = yield* run({});
    const root = path.join(directory, "ui-shots");
    yield* fs.makeDirectory(path.join(root, "run-old"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "run-recent"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "kept-by-the-user"), { recursive: true });
    yield* fs.utimes(path.join(root, "run-old"), OLD, OLD);
    yield* fs.utimes(path.join(root, "run-recent"), RECENT, RECENT);
    yield* fs.utimes(path.join(root, "kept-by-the-user"), OLD, OLD);
    yield* TestClock.adjust("48 hours");
    const fresh = yield* shooter.newRunDirectory();
    expect(yield* fs.exists(path.join(root, "run-old"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "run-recent"))).toBe(true);
    // Only the folders this service made are its to delete.
    expect(yield* fs.exists(path.join(root, "kept-by-the-user"))).toBe(true);
    expect(path.dirname(fresh)).toBe(root);
  }),
);

it.effect("gives up on a sign-in that never finishes, and revokes what it issued", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { shooter, outDir, log, closes } = yield* setup({ hang: new Set(["/pair"]), reached });
    const fiber = yield* Effect.forkChild(Effect.result(shooter.shoot(plan, outDir)));
    yield* Deferred.await(reached);
    yield* TestClock.adjust("60 seconds");
    expect(fiber.pollUnsafe(), "the sign-in timed out").toBeDefined();
    const result = yield* Fiber.join(fiber);
    if (result._tag !== "Failure") return expect.fail("expected the run to fail");
    expect(result.failure.reason).toBe("the browser did not sign in within 60 seconds");
    expect(closes).toEqual([1]);
    expect(log.filter((line) => line.startsWith("revoke"))).toEqual([
      "revoke link link-1",
      "revoke session ours",
    ]);
  }),
);

it.effect("times out one shot and still captures the next", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { shooter, outDir, closes, opened } = yield* setup({
      hang: new Set(["/usage"]),
      reached,
    });
    const fiber = yield* Effect.forkChild(
      Effect.result(
        shooter.shoot({ paths: ["/usage", "/settings/general"], widths: [1440] }, outDir),
      ),
    );
    yield* Deferred.await(reached);
    yield* TestClock.adjust("30 seconds");
    // The first shot gave up, so the run is already on the second page.
    expect(
      opened.some((line) => line.endsWith("/settings/general")),
      "the shot timed out",
    ).toBe(true);
    const result = yield* Fiber.join(fiber);
    if (result._tag !== "Success") return expect.fail("expected the run to finish");
    expect(result.success.shots.map((shot) => shot.error)).toEqual([
      "no capture within 30 seconds",
      undefined,
    ]);
    expect(closes).toHaveLength(2);
  }),
);

it.effect("ends a run that outlasts its limit, before its sessions could look stale", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const { shooter, outDir, log, closes } = yield* setup({ hang: new Set(["/hang"]), reached });
    // Every shot hangs for its own 30 seconds; a hundred of them in turn are 50 minutes.
    const paths = Array.from({ length: 100 }, () => "/hang") as [string, ...string[]];
    const fiber = yield* Effect.forkChild(Effect.result(shooter.shoot({ paths }, outDir)));
    yield* Deferred.await(reached);
    yield* TestClock.adjust("45 minutes");
    expect(fiber.pollUnsafe(), "the run hit its limit").toBeDefined();
    const result = yield* Fiber.join(fiber);
    if (result._tag !== "Failure") return expect.fail("expected the run to fail");
    expect(result.failure.reason).toBe("the run took longer than 45 minutes");
    expect(closes.length).toBeGreaterThan(0);
    expect(log.filter((line) => line.startsWith("revoke"))).toEqual([
      "revoke link link-1",
      "revoke session ours",
    ]);
  }),
);

it.effect("closes every window it opened, even when its pages fail", () =>
  Effect.gen(function* () {
    const { closes, result } = yield* run({ failing: new Set(["/usage", "/settings/general"]) });
    expect(result._tag).toBe("Success");
    expect([...closes].sort()).toEqual([1, 2, 3, 4, 5]);
  }),
);

it.effect("refuses a path that leaves the app before opening any page", () =>
  Effect.gen(function* () {
    for (const route of ["//evil.example/x", "/\\evil.example", "https://evil.example/"]) {
      const { opened, log, result } = yield* run({}, { paths: [route] });
      if (result._tag !== "Failure") return expect.fail(`${route} was accepted`);
      expect(result.failure.reason).toBe(`${route} is not a page of the app.`);
      expect(opened).toEqual([]);
      expect(log).toEqual([]);
    }
  }),
);

it.effect("revokes sessions an earlier run left behind, but only old ones of its own kind", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("2 hours");
    const { log } = yield* run({
      sessions: [
        asSession("stale", "ui-shoot:dead-run", 0),
        asSession("running-elsewhere", "ui-shoot:live-run", HOUR + HOUR / 2),
        asSession("old-but-not-ours", "one-time-token", 0),
      ],
    });
    expect(log.filter((line) => line.startsWith("revoke session"))).toEqual([
      "revoke session stale",
      "revoke session ours",
    ]);
  }),
);
