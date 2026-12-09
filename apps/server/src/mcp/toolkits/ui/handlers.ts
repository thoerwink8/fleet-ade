import {
  OrchestratorMcpFailure,
  uiControlScopes,
  WindowControlOperation,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ClientControl from "../../../ClientControl.ts";
import * as UiShoot from "../../../UiShoot.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { UiScreenshotToolkit, UiToolkit } from "./tools.ts";

type Outcome = Effect.Success<ReturnType<ClientControl.ClientControlShape["control"]>>;

const failure = (code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({ code, message });

const allowHint =
  "Ask the user to allow it from that window's command palette: Allow command-line control of this window.";

const notHeld = (scope: string) =>
  `This caller does not hold ${scope}: only an agent running in a T3 thread may use the app window tools.`;

const controlFailure =
  (client: string | undefined) =>
  (error: ClientControl.ControlError | ClientControl.ControlScopeError) => {
    if (error._tag === "ControlScopeError")
      return failure("capability_denied", notHeld(error.scope));
    switch (error.reason) {
      case "select an allowed window": {
        const candidates = error.candidates ?? [];
        return failure(
          "invalid_request",
          client !== undefined
            ? `Window ${client} is not connected or does not allow control. ${allowHint}`
            : candidates.length === 0
              ? `No window allows control. ${allowHint}`
              : `Several windows allow control; pass client, one of: ${candidates.join(", ")}.`,
        );
      }
      case "unsupported":
        return failure(
          "invalid_request",
          "This window cannot be captured; only the desktop app can.",
        );
      case "command unavailable":
        return failure("invalid_request", "The window cannot run that command right now.");
      case "timeout":
        return failure("orchestration_error", "The window did not answer within 5 seconds.");
      default:
        return failure("orchestration_error", `The window stopped answering: ${error.reason}.`);
    }
  };

const call = Effect.fn("UiToolkit.call")(function* (
  caller: McpToolAccess.WindowCaller,
  client: string | undefined,
  operation: Parameters<ClientControl.ClientControlShape["control"]>[1]["operation"],
) {
  const control = yield* ClientControl.ClientControl;
  return yield* control
    .control(caller, { client, operation })
    .pipe(Effect.mapError(controlFailure(client)));
});

const answered = <Kind extends Outcome["kind"]>(outcome: Outcome, kind: Kind) =>
  outcome.kind === kind
    ? Effect.succeed(outcome as Extract<Outcome, { readonly kind: Kind }>)
    : Effect.fail(failure("orchestration_error", "The window answered the wrong request."));

// Excess keys fail so an argument that does not belong to the command is not silently dropped.
const decodeOperation = Schema.decodeUnknownEffect(WindowControlOperation);

const pngSize = (base64: string) => {
  const head = Buffer.from(base64.slice(0, 44), "base64");
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (head.length < 24 || !head.subarray(0, 8).equals(signature)) return undefined;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
};

const handlers = {
  t3_ui_clients: McpToolAccess.controlsWindow((_params, caller) =>
    call(caller, undefined, { kind: "clients" }).pipe(
      Effect.flatMap((outcome) => answered(outcome, "clients")),
      Effect.map(({ clients }) => ({ clients })),
    ),
  ),
  t3_ui_list: McpToolAccess.controlsWindow(({ client }, caller) =>
    call(caller, client, { kind: "list" }).pipe(
      Effect.flatMap((outcome) => answered(outcome, "list")),
      Effect.map(({ commands }) => ({ commands })),
    ),
  ),
  t3_ui_state: McpToolAccess.controlsWindow(({ client }, caller) =>
    call(caller, client, { kind: "state" }).pipe(
      Effect.flatMap((outcome) => answered(outcome, "state")),
      Effect.map(({ route, sidebarOpen, settingsOpen, settingsSection }) => ({
        route,
        sidebarOpen,
        settingsOpen,
        settingsSection,
      })),
    ),
  ),
  // Not routed through ClientControl: the window is the run's own, so no user's window is touched. Only a thread's agent holds the scope.
  t3_ui_shoot: McpToolAccess.controlsWindow((plan, caller) =>
    Effect.gen(function* () {
      const scope = uiControlScopes.screenshot;
      if (!caller.scopes.includes(scope))
        return yield* failure("capability_denied", notHeld(scope));
      const shooter = yield* UiShoot.UiShoot;
      return yield* shooter.newRunDirectory().pipe(
        Effect.flatMap((outDir) => shooter.shoot(plan, outDir)),
        Effect.mapError((error) => failure("orchestration_error", error.message)),
      );
    }),
  ),
  t3_ui_run: McpToolAccess.controlsWindow(({ client, ...command }, caller) =>
    Effect.gen(function* () {
      const operation = yield* decodeOperation(
        { kind: "run", ...command },
        { onExcessProperty: "error" },
      ).pipe(
        Effect.mapError((error) =>
          failure("invalid_request", `Invalid command arguments: ${error.message}`),
        ),
      );
      yield* answered(yield* call(caller, client, operation), "run");
      return { ran: true as const };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof UiToolkit.tools>;

export const layer = McpToolAccess.toLayer(UiToolkit, handlers);

export const layerScreenshot = McpToolAccess.toLayer(UiScreenshotToolkit, {
  t3_ui_screenshot: McpToolAccess.controlsWindow(({ client }, caller) =>
    Effect.gen(function* () {
      const { png } = yield* answered(
        yield* call(caller, client, { kind: "screenshot" }),
        "screenshot",
      );
      const size = pngSize(png);
      if (size === undefined)
        return yield* failure("orchestration_error", "The window did not return a PNG image.");
      return { screenshot: { mimeType: "image/png" as const, data: png, ...size } };
    }),
  ),
});
