import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import { installDesktopIpcHandlers } from "./DesktopIpcHandlers.ts";
import { CAPTURE_PAGE_CHANNEL } from "./channels.ts";

it.effect("registers the capture channel when desktop IPC is installed", () =>
  Effect.gen(function* () {
    const channels = new Set<string>();
    const install = installDesktopIpcHandlers().pipe(
      Effect.provide([
        DesktopIpc.layerTest({
          handle: (channel) => void channels.add(channel),
          removeHandler: (channel) => void channels.delete(channel),
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
        Layer.mock(ElectronApp.ElectronApp)({ on: () => Effect.void }),
        Layer.mock(ElectronWindow.ElectronWindow)({}),
      ]),
    );
    // Registration captures handler dependencies; this test never invokes those handlers.
    yield* install.pipe(
      Effect.provideContext(
        Context.makeUnsafe<Exclude<Effect.Services<typeof install>, import("effect/Scope").Scope>>(
          new Map(),
        ),
      ),
    );
    assert.isTrue(channels.has(CAPTURE_PAGE_CHANNEL));
  }),
);
