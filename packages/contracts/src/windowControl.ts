import { AuthUiCaptureScope, AuthUiReadScope, AuthUiOperateScope } from "./auth.ts";
import * as Schema from "effect/Schema";

export const UiCommandId = Schema.Literals([
  "sidebar.toggle",
  "open-settings",
  "workspace.focusNext",
  "workspace.focusPrevious",
  "rightPanel.toggle",
  "terminal.toggle",
  "commandPalette.toggle",
  "thread.open",
]);

export const UiSettingsSection = Schema.Literals([
  "general",
  "projects",
  "providers",
  "diagnostics",
]);
export const uiControlScopes = {
  screenshot: AuthUiCaptureScope,
  clients: AuthUiReadScope,
  list: AuthUiReadScope,
  state: AuthUiReadScope,
  run: AuthUiOperateScope,
} as const;

export const WindowControlOperation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("screenshot") }),
  Schema.Struct({ kind: Schema.Literal("state") }),
  Schema.Struct({ kind: Schema.Literal("list") }),
  Schema.Struct({
    kind: Schema.Literal("run"),
    command: Schema.Literal("open-settings"),
    section: Schema.optionalKey(UiSettingsSection),
  }),
  Schema.Struct({
    kind: Schema.Literal("run"),
    command: Schema.Literals([
      "sidebar.toggle",
      "workspace.focusNext",
      "workspace.focusPrevious",
      "rightPanel.toggle",
      "terminal.toggle",
      "commandPalette.toggle",
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("run"),
    command: Schema.Literal("thread.open"),
    thread: Schema.NonEmptyString,
    environment: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);

export const WindowControlRequest = Schema.Struct({
  id: Schema.String,
  client: Schema.String,
  deadline: Schema.Number,
  operation: WindowControlOperation,
});

export const WindowControlResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unsupported") }),
  Schema.Struct({
    kind: Schema.Literal("screenshot"),
    png: Schema.String.check(Schema.isMaxLength(16 * 1024 * 1024)),
  }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
  Schema.Struct({ kind: Schema.Literal("run") }),
  Schema.Struct({
    kind: Schema.Literal("list"),
    commands: Schema.Array(
      Schema.Struct({
        id: UiCommandId,
        risk: Schema.Literal("low"),
        sections: Schema.optionalKey(Schema.Array(UiSettingsSection)),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("state"),
    route: Schema.String,
    sidebarOpen: Schema.Boolean,
    settingsOpen: Schema.Boolean,
    settingsSection: Schema.NullOr(Schema.String),
  }),
]);
