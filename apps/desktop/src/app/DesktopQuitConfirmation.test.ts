import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopQuitConfirmation from "./DesktopQuitConfirmation.ts";
import * as DesktopState from "./DesktopState.ts";

function run(input: {
  readonly titles: ReadonlyArray<string>;
  readonly quitting?: boolean;
  readonly answer?: Effect.Effect<Electron.MessageBoxReturnValue, never>;
}) {
  const shown: Electron.MessageBoxOptions[] = [];
  const layer = Layer.mergeAll(
    DesktopState.layer,
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      displayName: "Fleet ADE",
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
    Layer.succeed(ElectronDialog.ElectronDialog, {
      showMessageBox: (options) => {
        shown.push(options);
        return (input.answer ??
          Effect.succeed({ response: 0, checkboxChecked: false })) as ReturnType<
          ElectronDialog.ElectronDialog["Service"]["showMessageBox"]
        >;
      },
    } as ElectronDialog.ElectronDialog["Service"]),
  );
  return Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    yield* Ref.set(state.runningTurns, input.titles);
    yield* Ref.set(state.quitting, input.quitting ?? false);
    const confirmed = yield* DesktopQuitConfirmation.confirmQuit();
    return { confirmed, shown };
  }).pipe(Effect.provide(layer));
}

describe("DesktopQuitConfirmation", () => {
  it.effect("quits at once without asking when no turn is running", () =>
    Effect.gen(function* () {
      const { confirmed, shown } = yield* run({ titles: [] });
      assert.isTrue(confirmed);
      assert.deepEqual(shown, []);
    }),
  );

  it.effect("names the running sessions and quits on confirm", () =>
    Effect.gen(function* () {
      const { confirmed, shown } = yield* run({ titles: ["修登录页", "整理文档"] });
      assert.isTrue(confirmed);
      assert.equal(shown.length, 1);
      assert.equal(shown[0]?.message, "2 个会话正在运行");
      assert.include(shown[0]?.detail, "· 修登录页");
      assert.include(shown[0]?.detail, "· 整理文档");
      assert.equal(shown[0]?.defaultId, 1, "the default answer must be to stay");
    }),
  );

  it.effect("stays open when cancelled", () =>
    Effect.gen(function* () {
      const { confirmed } = yield* run({
        titles: ["修登录页"],
        answer: Effect.succeed({ response: 1, checkboxChecked: false }),
      });
      assert.isFalse(confirmed);
    }),
  );

  it.effect("does not hold back a quit already under way", () =>
    Effect.gen(function* () {
      const { confirmed, shown } = yield* run({ titles: ["修登录页"], quitting: true });
      assert.isTrue(confirmed);
      assert.deepEqual(shown, []);
    }),
  );

  it.effect("quits when the dialog cannot be shown", () =>
    Effect.gen(function* () {
      const { confirmed } = yield* run({ titles: ["修登录页"], answer: Effect.die("no display") });
      assert.isTrue(confirmed);
    }),
  );

  it("lists at most eight sessions and counts the rest", () => {
    const titles = Array.from({ length: 11 }, (_, index) => `会话${index + 1}`);
    const options = DesktopQuitConfirmation.quitConfirmationDialog("Fleet ADE", titles);
    assert.include(options.detail, "· 会话8");
    assert.notInclude(options.detail, "会话9");
    assert.include(options.detail, "另有 3 个");
  });
});
