import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopOpenAtLogin from "./DesktopOpenAtLogin.ts";
import * as DesktopState from "./DesktopState.ts";

type LoginItem = Partial<Electron.LoginItemSettings>;

function setup(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: ReadonlyArray<string>;
  /** What the operating system reports; `refuseWrites` keeps it unchanged by `setLoginItemSettings`. */
  readonly system?: LoginItem;
  readonly refuseWrites?: boolean;
  readonly throwOnWrite?: boolean;
  readonly trayActive?: boolean;
}) {
  const reads: Array<Electron.LoginItemSettingsOptions | undefined> = [];
  const writes: Electron.Settings[] = [];
  let system: LoginItem = input.system ?? { openAtLogin: false };
  const layer = Layer.effect(DesktopOpenAtLogin.DesktopOpenAtLogin, DesktopOpenAtLogin.make).pipe(
    Layer.provideMerge(DesktopState.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: input.platform,
          isPackaged: input.isPackaged ?? true,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(HostProcess.Environment, input.env ?? {}),
        Layer.succeed(HostProcess.Arguments, input.argv ?? ["app.exe"]),
        Layer.succeed(ElectronApp.ElectronApp, {
          getLoginItemSettings: (options?: Electron.LoginItemSettingsOptions) =>
            Effect.sync(() => {
              reads.push(options);
              return system as Electron.LoginItemSettings;
            }),
          setLoginItemSettings: (settings: Electron.Settings) =>
            Effect.sync(() => {
              writes.push(settings);
              if (input.throwOnWrite) throw new Error("registry write denied");
              if (!input.refuseWrites)
                system = { ...system, openAtLogin: settings.openAtLogin === true };
            }),
        } as unknown as ElectronApp.ElectronApp["Service"]),
      ),
    ),
  );
  const withTray = Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    yield* Ref.set(state.trayActive, input.trayActive ?? false);
  });
  return {
    reads,
    writes,
    layer,
    withTray,
    setSystem: (next: LoginItem) => {
      system = next;
    },
  };
}

describe("DesktopOpenAtLogin", () => {
  it("names why the option is unavailable, in the order platform, build, portable", () => {
    const resolve = DesktopOpenAtLogin.resolveUnavailable;
    assert.equal(resolve({ platform: "linux", isPackaged: true, portable: false }), "platform");
    assert.equal(resolve({ platform: "linux", isPackaged: false, portable: true }), "platform");
    assert.equal(resolve({ platform: "win32", isPackaged: false, portable: false }), "unpackaged");
    assert.equal(resolve({ platform: "darwin", isPackaged: false, portable: false }), "unpackaged");
    assert.equal(resolve({ platform: "win32", isPackaged: true, portable: true }), "portable");
    assert.equal(resolve({ platform: "win32", isPackaged: true, portable: false }), null);
    assert.equal(resolve({ platform: "darwin", isPackaged: true, portable: false }), null);
  });

  it("reads an item the user switched off in system settings as off", () => {
    const enabled = DesktopOpenAtLogin.isLoginItemEnabled;
    assert.isTrue(enabled("win32", { openAtLogin: true, executableWillLaunchAtLogin: true }));
    // Task Manager's Startup tab leaves the Run entry and deactivates it.
    assert.isFalse(enabled("win32", { openAtLogin: true, executableWillLaunchAtLogin: false }));
    assert.isFalse(enabled("win32", { openAtLogin: false, executableWillLaunchAtLogin: false }));
    assert.isTrue(enabled("darwin", { openAtLogin: true, status: "enabled" }));
    // macOS 13 and later: switched off under System Settings > General > Login Items.
    assert.isFalse(enabled("darwin", { openAtLogin: true, status: "requires-approval" }));
    assert.isFalse(enabled("darwin", { openAtLogin: false, status: "not-registered" }));
  });

  it("opens without a window only where the user has a way back", () => {
    const resolve = DesktopOpenAtLogin.resolveStartHidden;
    assert.isTrue(resolve({ launchedAtLogin: true, platform: "win32", trayActive: true }));
    assert.isFalse(resolve({ launchedAtLogin: true, platform: "win32", trayActive: false }));
    assert.isTrue(resolve({ launchedAtLogin: true, platform: "darwin", trayActive: false }));
    assert.isFalse(resolve({ launchedAtLogin: false, platform: "win32", trayActive: true }));
    assert.isFalse(resolve({ launchedAtLogin: false, platform: "darwin", trayActive: true }));
  });

  it.effect("enables the login item on Windows with the hidden argument and reads it back", () => {
    const { reads, writes, layer } = setup({ platform: "win32" });
    return Effect.gen(function* () {
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      assert.deepEqual(yield* openAtLogin.state, { enabled: false, unavailable: null });
      const result = yield* openAtLogin.setEnabled(true);
      assert.deepEqual(result, { enabled: true, unavailable: null });
      assert.deepEqual(writes, [{ openAtLogin: true, args: ["--hidden"] }]);
      assert.isTrue(
        reads.every((options) => options?.args?.[0] === "--hidden"),
        "the Run entry is found by its arguments, so every read passes them",
      );
      assert.deepEqual(yield* openAtLogin.setEnabled(false), {
        enabled: false,
        unavailable: null,
      });
      assert.deepEqual(writes[1], { openAtLogin: false, args: ["--hidden"] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("enables the login item on macOS without arguments", () => {
    const { writes, layer } = setup({ platform: "darwin", system: { status: "not-registered" } });
    return Effect.gen(function* () {
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      // The fake system reports the write but its approval status stays "not-registered".
      assert.deepEqual(yield* openAtLogin.setEnabled(true), { enabled: false, unavailable: null });
      assert.deepEqual(writes, [{ openAtLogin: true }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("follows the system when the user changes it outside the app", () => {
    const { layer, setSystem } = setup({
      platform: "win32",
      system: { openAtLogin: true, executableWillLaunchAtLogin: true },
    });
    return Effect.gen(function* () {
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      assert.isTrue((yield* openAtLogin.state).enabled);
      setSystem({ openAtLogin: true, executableWillLaunchAtLogin: false });
      assert.isFalse((yield* openAtLogin.state).enabled);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows what the system kept when it refuses or fails the change", () =>
    Effect.gen(function* () {
      for (const options of [{ refuseWrites: true }, { throwOnWrite: true }]) {
        const { writes, layer } = setup({ platform: "win32", ...options });
        yield* Effect.gen(function* () {
          const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
          assert.deepEqual(yield* openAtLogin.setEnabled(true), {
            enabled: false,
            unavailable: null,
          });
          assert.equal(writes.length, 1);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect.each([
    { name: "Linux", platform: "linux", unavailable: "platform" },
    {
      name: "a development build",
      platform: "win32",
      isPackaged: false,
      unavailable: "unpackaged",
    },
    {
      name: "a portable build",
      platform: "win32",
      env: { PORTABLE_EXECUTABLE_FILE: "C:\\Apps\\Fleet ADE.exe" },
      unavailable: "portable",
    },
  ] as const)("never touches the system on $name", (options) => {
    const { reads, writes, layer } = setup({ ...options, system: { openAtLogin: true } });
    return Effect.gen(function* () {
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      const expected = { enabled: false, unavailable: options.unavailable };
      assert.deepEqual(yield* openAtLogin.state, expected);
      assert.deepEqual(yield* openAtLogin.setEnabled(true), expected);
      assert.deepEqual(writes, []);
      assert.deepEqual(reads, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      name: "Windows login launch with a tray",
      platform: "win32",
      argv: ["a.exe", "--hidden"],
      trayActive: true,
      hidden: true,
    },
    {
      name: "Windows login launch without a tray",
      platform: "win32",
      argv: ["a.exe", "--hidden"],
      trayActive: false,
      hidden: false,
    },
    {
      name: "Windows manual launch",
      platform: "win32",
      argv: ["a.exe"],
      trayActive: true,
      hidden: false,
    },
    {
      name: "Linux autostart entry with the argument",
      platform: "linux",
      argv: ["a", "--hidden"],
      trayActive: true,
      hidden: true,
    },
    {
      name: "macOS login launch",
      platform: "darwin",
      system: { wasOpenedAtLogin: true },
      trayActive: false,
      hidden: true,
    },
    {
      name: "macOS manual launch",
      platform: "darwin",
      system: { wasOpenedAtLogin: false },
      trayActive: false,
      hidden: false,
    },
  ] as const)("start hidden is $hidden: $name", (options) => {
    const { layer, withTray } = setup({
      platform: options.platform,
      argv: "argv" in options ? options.argv : ["app"],
      system: "system" in options ? options.system : { openAtLogin: false },
      trayActive: options.trayActive,
    });
    return Effect.gen(function* () {
      yield* withTray;
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      const state = yield* DesktopState.DesktopState;
      yield* openAtLogin.applyLaunchMode;
      assert.equal(yield* Ref.get(state.startHidden), options.hidden);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      name: "macOS login launch",
      platform: "darwin",
      system: { wasOpenedAtLogin: true },
      ignored: true,
    },
    {
      name: "macOS manual launch",
      platform: "darwin",
      system: { wasOpenedAtLogin: false },
      ignored: false,
    },
    {
      name: "macOS launch with the argument only",
      platform: "darwin",
      system: { wasOpenedAtLogin: false },
      argv: ["app", "--hidden"],
      ignored: false,
    },
    {
      name: "Windows login launch",
      platform: "win32",
      system: { openAtLogin: true },
      argv: ["a.exe", "--hidden"],
      ignored: false,
    },
  ] as const)("ignores activate right after the launch: $ignored ($name)", (options) => {
    const { layer, withTray } = setup({
      platform: options.platform,
      argv: "argv" in options ? options.argv : ["app"],
      system: options.system,
      trayActive: true,
    });
    return Effect.gen(function* () {
      yield* withTray;
      const openAtLogin = yield* DesktopOpenAtLogin.DesktopOpenAtLogin;
      const state = yield* DesktopState.DesktopState;
      yield* openAtLogin.applyLaunchMode;
      assert.equal(
        yield* Ref.get(state.ignoreActivateUntil),
        options.ignored ? DesktopOpenAtLogin.LOGIN_ACTIVATE_GRACE_MS : 0,
      );
    }).pipe(Effect.provide(layer));
  });
});
