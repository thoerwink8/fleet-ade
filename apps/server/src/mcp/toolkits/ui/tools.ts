import {
  OrchestratorMcpFailure,
  UiCommandId,
  UiSettingsSection,
  UiShootManifest,
  UiShootPlan,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ClientControl from "../../../ClientControl.ts";
import * as UiShoot from "../../../UiShoot.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Client = Schema.optional(
  Schema.String.annotate({
    description: "Window id from t3_ui_clients. Omit when exactly one window allows control.",
  }),
);

const imageShared = {
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ClientControl.ClientControl,
    ThreadManagementService.ThreadManagementService,
  ],
};
const shared = { ...imageShared, failureMode: "return" as const };

const ClientsTool = Tool.make("t3_ui_clients", {
  ...shared,
  description:
    "List the user's T3 Code windows. Only a window the user allowed (command palette: Allow command-line control of this window) accepts the other t3_ui_* tools; if none is allowed, ask the user to allow one.",
  // An empty Struct advertises as `not null`, which MCP clients reject; a record with no values is an object.
  parameters: Schema.Record(Schema.String, Schema.Never),
  success: Schema.Struct({
    clients: Schema.Array(
      Schema.Struct({ id: Schema.String, allowed: Schema.Boolean, canCapture: Schema.Boolean }),
    ),
  }),
})
  .annotate(Tool.Title, "List app windows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ListTool = Tool.make("t3_ui_list", {
  ...shared,
  description: "List the commands an allowed window accepts for t3_ui_run.",
  parameters: Schema.Struct({ client: Client }),
  success: Schema.Struct({
    commands: Schema.Array(
      Schema.Struct({
        id: UiCommandId,
        risk: Schema.Literal("low"),
        sections: Schema.optional(Schema.Array(UiSettingsSection)),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "List app window commands")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const StateTool = Tool.make("t3_ui_state", {
  ...shared,
  description: "Read what an allowed window shows: its route, sidebar and Settings state.",
  parameters: Schema.Struct({ client: Client }),
  success: Schema.Struct({
    route: Schema.String,
    sidebarOpen: Schema.Boolean,
    settingsOpen: Schema.Boolean,
    settingsSection: Schema.NullOr(Schema.String),
  }),
})
  .annotate(Tool.Title, "Read app window state")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const RunTool = Tool.make("t3_ui_run", {
  ...shared,
  description:
    "Run one command in an allowed window, changing what the user sees, such as opening Settings or a thread. Use it to show or check something, not for unrelated navigation. `section` is for open-settings; `thread` and `environment` are for thread.open.",
  parameters: Schema.Struct({
    command: UiCommandId,
    section: Schema.optional(UiSettingsSection),
    thread: Schema.optional(Schema.NonEmptyString),
    environment: Schema.optional(Schema.NonEmptyString),
    client: Client,
  }),
  success: Schema.Struct({ ran: Schema.Literal(true) }),
})
  .annotate(Tool.Title, "Run an app window command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const ShootTool = Tool.make("t3_ui_shoot", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    UiShoot.UiShoot,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Screenshot app pages in a headless window of its own on this computer: every path × width × color scheme in the plan, as PNG files in a new folder. No window needs to be open or allowed. Paths are app routes such as /usage or /settings/general. Defaults: widths [1440], height 900, colorSchemes [light]. Returns the folder and, per shot, its file, the console errors and warnings the page logged, and an error when the page could not be captured; read the PNG files from the folder.",
  parameters: UiShootPlan,
  success: UiShootManifest,
})
  .annotate(Tool.Title, "Screenshot app pages")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

export const ScreenshotTool = Tool.make("t3_ui_screenshot", {
  // Raised, not returned: the image registration turns a failure into an error result.
  ...imageShared,
  description: "Screenshot an allowed window as an image. The desktop app only.",
  parameters: Schema.Struct({ client: Client }),
  success: Schema.Struct({
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/png"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
})
  .annotate(Tool.Title, "Screenshot the app window")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const UiToolkit = Toolkit.make(ClientsTool, ListTool, StateTool, RunTool, ShootTool);

export const UiScreenshotToolkit = Toolkit.make(ScreenshotTool);
