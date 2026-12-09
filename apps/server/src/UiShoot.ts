import {
  AuthStandardClientScopes,
  type UiShootManifest,
  type UiShootPlan,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as HeadlessChrome from "./htmlRender/headlessChrome.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "./preview/PreviewBrowserHost.ts";

export class UiShootError extends Schema.TaggedError<UiShootError>()("UiShootError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const toShootError = (error: { readonly message: string }) =>
  new UiShootError({ reason: error.message });

export const manifestText = (manifest: UiShootManifest) => `${JSON.stringify(manifest, null, 2)}\n`;

const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const SIGN_IN_TTL = Duration.minutes(2);
const SHOT_TIMEOUT = "30 seconds";
// Starting the browser and signing in; a page that never loads must not hold the run, or the gate behind it.
const LOGIN_TIMEOUT = "60 seconds";
// A command killed mid-run cannot revoke its session; the next run does. The whole run must end
// well inside this hour, or another process (the CLI and the server share no lock) would revoke a live one.
const STALE_SESSION_MS = 60 * 60 * 1000;
const RUN_TIMEOUT = "45 minutes";
const RUN_DIRECTORY_PREFIX = "run-";
const SHOT_CONCURRENCY = 3;
const SHOT_SESSION_SUBJECT = "ui-shoot";
const MAX_KEPT_RUNS_AGE_MS = 24 * 60 * 60 * 1000;
const MANIFEST_FILE = "manifest.json";

// The pairing page signs in and then leaves itself; going on earlier cancels the sign-in.
const LEFT_PAIRING_PAGE = `!location.pathname.startsWith("/pair")`;
// The page ships with a boot shell that the app replaces once it has rendered.
const APP_STARTED = `document.getElementById("boot-shell") === null`;
// A page shows its data after the load event; wait until the DOM has stopped changing, at most 6 seconds.
const PAGE_QUIET = `new Promise((resolve) => {
  let timer;
  const done = () => { observer.disconnect(); clearTimeout(timer); resolve(true); };
  const rearm = () => { clearTimeout(timer); timer = setTimeout(done, 500); };
  const observer = new MutationObserver(rearm);
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  rearm();
  setTimeout(done, 6000);
})`;

interface Failure {
  readonly message: string;
}

/** What a shot needs of a browser page; `HeadlessChrome.AppPage` is the real one. */
export interface ShootPage {
  readonly open: (url: string) => Effect.Effect<void, Failure>;
  /** Resolves when the promise `expression` does. */
  readonly waitFor: (expression: string, reason: string) => Effect.Effect<void, Failure>;
  /** Resolves when `expression` is true, asking again across navigations. */
  readonly pollUntil: (expression: string, reason: string) => Effect.Effect<void, Failure>;
  readonly screenshot: (height: number) => Effect.Effect<string, Failure>;
  readonly takeConsoleMessages: () => ReadonlyArray<{
    readonly level: string;
    readonly text: string;
  }>;
  readonly close: Effect.Effect<void>;
}

export interface ShootBrowser {
  readonly openPage: (
    width: number,
    height: number,
    colorScheme: "light" | "dark",
  ) => Effect.Effect<ShootPage, Failure>;
}

export type LaunchBrowser = Effect.Effect<ShootBrowser, Failure, Scope.Scope>;

const slug = (path: string) =>
  path
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "home";

/** One shot per page, width and color scheme, in the order the plan lists them. */
export const expandPlan = (plan: UiShootPlan) => {
  const widths = [...new Set(plan.widths ?? [DEFAULT_WIDTH])];
  const colorSchemes = [...new Set(plan.colorSchemes ?? (["light"] as const))];
  const height = plan.height ?? DEFAULT_HEIGHT;
  return plan.paths.flatMap((path, index) =>
    widths.flatMap((width) =>
      colorSchemes.map((colorScheme) => ({
        path,
        width,
        height,
        colorScheme,
        file: `${String(index + 1).padStart(2, "0")}-${slug(path)}-${width}-${colorScheme}.png`,
      })),
    ),
  );
};

/** The last check before any page is opened: a path must stay on the app's own origin. */
const isAppPath = (route: string, appUrl: string) => {
  try {
    return new URL(route, appUrl).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
};

export const make = Effect.fn("UiShoot.make")(function* (options: {
  /** Where a browser on this machine reaches the app: the dev server when there is one. */
  readonly appUrl: string;
  readonly launch: LaunchBrowser;
  /** Runs before the sign-in clock starts: the first run downloads the browser, which takes minutes. */
  readonly install?: Effect.Effect<void, Failure>;
  readonly baseDir: string;
}) {
  const install = options.install ?? Effect.void;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  // One browser at a time: each run owns a window and a sign-in.
  const gate = yield* Semaphore.make(1);

  /** The window signs in with its own pairing link, and both the link and the session it makes end with the run. */
  const signIn = Effect.fn("UiShoot.signIn")(function* (page: ShootPage) {
    const subject = `${SHOT_SESSION_SUBJECT}:${SecureRandom.uuidV4Unsafe()}`;
    const link = yield* Effect.acquireRelease(
      auth.createPairingLink({
        ttl: SIGN_IN_TTL,
        label: "t3 ui shoot",
        subject,
        scopes: AuthStandardClientScopes,
      }),
      (issued) =>
        auth.revokePairingLink(issued.id).pipe(
          Effect.andThen(auth.listSessions()),
          Effect.flatMap((sessions) =>
            Effect.forEach(
              sessions.filter((session) => session.subject === subject),
              (session) => auth.revokeSession(session.sessionId),
              { discard: true },
            ),
          ),
          Effect.ignore({ log: true }),
        ),
    );
    const url = new URL("/pair", options.appUrl);
    url.hash = new URLSearchParams([["token", link.credential]]).toString();
    yield* page.open(url.toString());
    yield* page.pollUntil(LEFT_PAIRING_PAGE, "the app did not accept the command's sign-in");
    page.takeConsoleMessages();
  }, Effect.mapError(toShootError));

  const sweepStaleSessions = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const sessions = yield* auth.listSessions();
    yield* Effect.forEach(
      sessions.filter(
        (session) =>
          session.subject.startsWith(`${SHOT_SESSION_SUBJECT}:`) &&
          now - DateTime.toEpochMillis(session.issuedAt) > STALE_SESSION_MS,
      ),
      (session) => auth.revokeSession(session.sessionId),
      { discard: true },
    );
  }).pipe(Effect.ignore({ log: true }));

  const shoot = Effect.fn("UiShoot.shoot")(
    function* (plan: UiShootPlan, outDir: string) {
      const shots = expandPlan(plan);
      const outside = shots.find((shot) => !isAppPath(shot.path, options.appUrl));
      if (outside !== undefined)
        return yield* new UiShootError({ reason: `${outside.path} is not a page of the app.` });
      yield* sweepStaleSessions;
      yield* fs.makeDirectory(outDir, { recursive: true });
      yield* install;
      const browser = yield* Effect.gen(function* () {
        const launched = yield* options.launch;
        const first = shots[0]!;
        const login = yield* launched.openPage(first.width, first.height, first.colorScheme);
        yield* signIn(login).pipe(Effect.ensuring(login.close));
        return launched;
      }).pipe(
        Effect.timeoutOrElse({
          duration: LOGIN_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new UiShootError({ reason: `the browser did not sign in within ${LOGIN_TIMEOUT}` }),
            ),
        }),
      );

      // Pages of one width and color scheme share a window; the sign-in is shared by the browser.
      const groups = [
        ...Map.groupBy(shots, (shot) => `${shot.width}x${shot.colorScheme}`).values(),
      ];
      const entries = yield* Effect.forEach(
        groups,
        (group) =>
          Effect.gen(function* () {
            const head = group[0]!;
            const page = yield* browser.openPage(head.width, head.height, head.colorScheme);
            return yield* Effect.forEach(group, (shot) =>
              Effect.gen(function* () {
                page.takeConsoleMessages();
                yield* page.open(new URL(shot.path, options.appUrl).toString());
                yield* page.pollUntil(APP_STARTED, "the app did not start");
                yield* page.waitFor(PAGE_QUIET, "the page never settled");
                const png = yield* page.screenshot(shot.height);
                yield* fs.writeFile(path.join(outDir, shot.file), Buffer.from(png, "base64"));
                return { ...shot, console: page.takeConsoleMessages() };
              }).pipe(
                Effect.timeoutOrElse({
                  duration: SHOT_TIMEOUT,
                  orElse: () => Effect.fail({ message: `no capture within ${SHOT_TIMEOUT}` }),
                }),
                Effect.catch((error: Failure) =>
                  Effect.succeed({ ...shot, console: [], error: error.message }),
                ),
              ),
            ).pipe(Effect.ensuring(page.close));
          }).pipe(
            Effect.catch((error: Failure) =>
              Effect.succeed(group.map((shot) => ({ ...shot, console: [], error: error.message }))),
            ),
          ),
        { concurrency: SHOT_CONCURRENCY },
      );
      const byFile = new Map(entries.flat().map((entry) => [entry.file, entry]));
      const manifest: UiShootManifest = {
        outDir,
        shots: shots.map((shot) => {
          const { file, path: route, width, height, colorScheme } = shot;
          const done = byFile.get(file)!;
          return {
            path: route,
            width,
            height,
            colorScheme,
            file,
            console: done.console.flatMap((message) =>
              message.level === "error" || message.level === "warning"
                ? [{ level: message.level, text: message.text }]
                : [],
            ),
            ...("error" in done ? { error: done.error } : {}),
          };
        }),
      };
      yield* fs.writeFileString(path.join(outDir, MANIFEST_FILE), manifestText(manifest));
      return manifest;
    },
    (effect) =>
      Effect.scoped(
        gate.withPermits(1)(
          effect.pipe(
            Effect.timeoutOrElse({
              duration: RUN_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new UiShootError({ reason: `the run took longer than ${RUN_TIMEOUT}` }),
                ),
            }),
          ),
        ),
      ),
    Effect.mapError(toShootError),
  );

  /** A fresh folder under the T3 home for a caller that has none of its own; runs older than a day go first. */
  const newRunDirectory = Effect.fn("UiShoot.newRunDirectory")(function* () {
    const root = path.join(options.baseDir, "ui-shots");
    yield* fs.makeDirectory(root, { recursive: true });
    const now = yield* Clock.currentTimeMillis;
    for (const name of (yield* fs.readDirectory(root)).filter((entry) =>
      entry.startsWith(RUN_DIRECTORY_PREFIX),
    )) {
      const modified = yield* fs.stat(path.join(root, name)).pipe(
        Effect.map((info) => Option.map(info.mtime, (date) => date.getTime())),
        Effect.orElseSucceed(() => Option.none<number>()),
      );
      if (Option.isSome(modified) && now - modified.value > MAX_KEPT_RUNS_AGE_MS)
        yield* fs.remove(path.join(root, name), { recursive: true }).pipe(Effect.ignore);
    }
    return yield* fs.makeTempDirectory({ directory: root, prefix: RUN_DIRECTORY_PREFIX });
  }, Effect.mapError(toShootError));

  return { shoot, newRunDirectory };
});

export class UiShoot extends Context.Service<UiShoot, Effect.Success<ReturnType<typeof make>>>()(
  "t3/UiShoot",
) {}

/** The real browser: the headless shell T3 already installs for HTML previews. */
export const layer = (options: { readonly appUrl: string; readonly baseDir: string }) =>
  Layer.effect(
    UiShoot,
    Effect.gen(function* () {
      const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
      const environment = yield* HostProcess.Environment;
      const services = yield* Effect.context<
        FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
      >();
      const noSandbox = PreviewBrowserHost.sandboxDisabled(environment);
      const launch: LaunchBrowser = previewBrowser.executable.pipe(
        Effect.flatMap((executable) => HeadlessChrome.launchAppBrowser({ executable, noSandbox })),
        Effect.provideContext(services),
      );
      return UiShoot.of(
        yield* make({
          ...options,
          launch,
          install: previewBrowser.executable.pipe(Effect.asVoid, Effect.provideContext(services)),
        }),
      );
    }),
  );
