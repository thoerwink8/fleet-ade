import type { KeybindingShortcut } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronGlobalShortcut from "../electron/ElectronGlobalShortcut.ts";
import * as DesktopSummonShortcut from "./DesktopSummonShortcut.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const key = (name: string): KeybindingShortcut => ({
  key: name,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: true,
  modKey: true,
});
const KEY_J = key("j");
const KEY_K = key("k");
const KEY_J_ACCELERATOR = "CommandOrControl+Alt+J";
const KEY_K_ACCELERATOR = "CommandOrControl+Alt+K";

function setup(
  options: {
    readonly heldByOthers?: ReadonlyArray<string>;
    readonly saved?: KeybindingShortcut | null;
  } = {},
) {
  const calls: string[] = [];
  const held = new Set(options.heldByOthers ?? []);
  const registered = new Map<string, () => void>();
  const appListeners = new Map<string, () => void>();
  const globalShortcut = ElectronGlobalShortcut.ElectronGlobalShortcut.of({
    register: (accelerator, onPress) =>
      Effect.sync(() => {
        calls.push(`register ${accelerator}`);
        if (held.has(accelerator)) return false;
        registered.set(accelerator, onPress);
        return true;
      }),
    unregister: (accelerator) =>
      Effect.sync(() => {
        calls.push(`unregister ${accelerator}`);
        registered.delete(accelerator);
      }),
    unregisterAll: Effect.sync(() => {
      calls.push("unregisterAll");
      registered.clear();
    }),
  });
  const layer = DesktopSummonShortcut.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopAppSettings.layerTest({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          summonShortcut: options.saved ?? null,
        }),
        Layer.succeed(ElectronGlobalShortcut.ElectronGlobalShortcut, globalShortcut),
        Layer.succeed(ElectronApp.ElectronApp, {
          on: (eventName: string, listener: () => void) =>
            Effect.sync(() => {
              appListeners.set(eventName, listener);
            }),
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          summonMain: Effect.sync(() => calls.push("summon")),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
      ),
    ),
  );
  return { calls, held, registered, appListeners, layer };
}

describe("DesktopSummonShortcut", () => {
  it.effect("registers no global key until one is set", () => {
    const { calls, layer } = setup();
    return Effect.gen(function* () {
      yield* DesktopSummonShortcut.DesktopSummonShortcut;
      assert.deepEqual(calls, []);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("registers the key and brings the window forward when it is pressed", () => {
    const { calls, registered, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      assert.deepEqual(yield* summon.set(KEY_J), { ok: true });
      assert.deepEqual(calls, [`register ${KEY_J_ACCELERATOR}`]);
      registered.get(KEY_J_ACCELERATOR)?.();
      yield* Effect.yieldNow;
      assert.deepEqual(calls.slice(1), ["summon"]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("reports a key another application holds and stays unregistered", () => {
    const { calls, registered, layer } = setup({ heldByOthers: [KEY_J_ACCELERATOR] });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      assert.deepEqual(yield* summon.set(KEY_J), { ok: false, reason: "in-use", restored: false });
      assert.deepEqual(calls, [`register ${KEY_J_ACCELERATOR}`]);
      assert.equal(registered.size, 0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("reports a key that cannot be global without touching the key in use", () => {
    const { calls, registered, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      const bare = { ...KEY_J, altKey: false, modKey: false };
      assert.deepEqual(yield* summon.set(bare), {
        ok: false,
        reason: "unsupported",
        restored: false,
      });
      assert.deepEqual(calls, []);
      yield* summon.set(KEY_J);
      assert.deepEqual(yield* summon.set(bare), {
        ok: false,
        reason: "unsupported",
        restored: true,
      });
      assert.deepEqual([...registered.keys()], [KEY_J_ACCELERATOR]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("releases the old key before taking the new one", () => {
    const { calls, registered, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.set(KEY_J);
      calls.length = 0;
      assert.deepEqual(yield* summon.set(KEY_K), { ok: true });
      assert.deepEqual(calls, [`unregister ${KEY_J_ACCELERATOR}`, `register ${KEY_K_ACCELERATOR}`]);
      assert.deepEqual([...registered.keys()], [KEY_K_ACCELERATOR]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("keeps the old key when the new one is taken by another application", () => {
    const { calls, registered, layer } = setup({ heldByOthers: [KEY_K_ACCELERATOR] });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.set(KEY_J);
      calls.length = 0;
      assert.deepEqual(yield* summon.set(KEY_K), { ok: false, reason: "in-use", restored: true });
      assert.deepEqual(calls, [
        `unregister ${KEY_J_ACCELERATOR}`,
        `register ${KEY_K_ACCELERATOR}`,
        `register ${KEY_J_ACCELERATOR}`,
      ]);
      assert.deepEqual([...registered.keys()], [KEY_J_ACCELERATOR]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("ends with nothing registered when the old key cannot be taken back", () => {
    const { calls, held, registered, layer } = setup({ heldByOthers: [KEY_K_ACCELERATOR] });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.set(KEY_J);
      // Another application grabs the freed key between the two registrations.
      held.add(KEY_J_ACCELERATOR);
      assert.deepEqual(yield* summon.set(KEY_K), { ok: false, reason: "in-use", restored: false });
      assert.equal(registered.size, 0);
      // Nothing is left registered, so clearing has nothing to release.
      calls.length = 0;
      assert.deepEqual(yield* summon.set(null), { ok: true });
      assert.deepEqual(calls, []);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("clearing releases the key and setting the same key again is a no-op", () => {
    const { calls, registered, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.set(KEY_J);
      calls.length = 0;
      assert.deepEqual(yield* summon.set(KEY_J), { ok: true });
      assert.deepEqual(calls, []);
      assert.deepEqual(yield* summon.set(null), { ok: true });
      assert.deepEqual(calls, [`unregister ${KEY_J_ACCELERATOR}`]);
      assert.equal(registered.size, 0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("registers the saved key at a cold start with no window or renderer", () => {
    const { calls, registered, layer } = setup({ saved: KEY_J });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      assert.deepEqual(calls, [], "nothing registers until restore runs");
      yield* summon.restore;
      assert.deepEqual(calls, [`register ${KEY_J_ACCELERATOR}`]);
      registered.get(KEY_J_ACCELERATOR)?.();
      yield* Effect.yieldNow;
      assert.deepEqual(calls.slice(1), ["summon"]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("registers nothing at a cold start with no saved key", () => {
    const { calls, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.restore;
      assert.deepEqual(calls, []);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("lets the renderer sync replace the saved key and saves the new one", () => {
    const { calls, registered, layer } = setup({ saved: KEY_J });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* summon.restore;
      calls.length = 0;
      assert.deepEqual(yield* summon.set(KEY_K), { ok: true });
      assert.deepEqual(calls, [`unregister ${KEY_J_ACCELERATOR}`, `register ${KEY_K_ACCELERATOR}`]);
      assert.deepEqual([...registered.keys()], [KEY_K_ACCELERATOR]);
      assert.deepEqual((yield* settings.get).summonShortcut, KEY_K);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("a cleared key is not registered at the next cold start", () => {
    const first = setup({ saved: KEY_J });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* summon.restore;
      assert.deepEqual(yield* summon.set(null), { ok: true });
      const saved = (yield* settings.get).summonShortcut;
      assert.isNull(saved);
      const second = setup({ saved });
      yield* Effect.gen(function* () {
        const next = yield* DesktopSummonShortcut.DesktopSummonShortcut;
        yield* next.restore;
        assert.deepEqual(second.calls, []);
      }).pipe(Effect.scoped, Effect.provide(second.layer));
    }).pipe(Effect.scoped, Effect.provide(first.layer));
  });

  it.effect("keeps the saved key when a new key is refused", () => {
    const { layer } = setup({ saved: KEY_J, heldByOthers: [KEY_K_ACCELERATOR] });
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* summon.restore;
      assert.deepEqual(yield* summon.set(KEY_K), { ok: false, reason: "in-use", restored: true });
      assert.deepEqual((yield* settings.get).summonShortcut, KEY_J);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("unregisters everything when the app is about to quit", () => {
    const { calls, appListeners, registered, layer } = setup();
    return Effect.gen(function* () {
      const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
      yield* summon.set(KEY_J);
      appListeners.get("will-quit")?.();
      yield* Effect.yieldNow;
      assert.equal(registered.size, 0);
      assert.include(calls, "unregisterAll");
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("unregisters everything when the application scope closes", () => {
    const { calls, registered, layer } = setup();
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const summon = yield* DesktopSummonShortcut.DesktopSummonShortcut;
        yield* summon.set(KEY_J);
        assert.equal(registered.size, 1);
      }).pipe(Effect.scoped, Effect.provide(layer));
      assert.equal(registered.size, 0);
      assert.include(calls, "unregisterAll");
    });
  });
});
