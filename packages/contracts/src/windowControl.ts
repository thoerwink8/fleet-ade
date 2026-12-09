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

const ViewportSize = Schema.Int.check(Schema.isBetween({ minimum: 240, maximum: 4000 }));

/** An app route on the window's own origin: one leading slash, no whitespace or backslash. */
export const UiShootPath = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.isPattern(/^\/(?!\/)[^\s\\]*$/),
);

export const UiColorScheme = Schema.Literals(["light", "dark"]);

/** Pages × widths × color schemes, shot in a window that only the running command owns. */
export const UiShootPlan = Schema.Struct({
  paths: Schema.NonEmptyArray(UiShootPath).check(Schema.isMaxLength(100)),
  widths: Schema.optionalKey(Schema.NonEmptyArray(ViewportSize).check(Schema.isMaxLength(8))),
  height: Schema.optionalKey(ViewportSize),
  colorSchemes: Schema.optionalKey(
    Schema.NonEmptyArray(UiColorScheme).check(Schema.isMaxLength(2)),
  ),
});
export type UiShootPlan = typeof UiShootPlan.Type;

export const UiShootEntry = Schema.Struct({
  path: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  colorScheme: UiColorScheme,
  file: Schema.String,
  /** Console errors and warnings the page logged while it loaded. */
  console: Schema.Array(
    Schema.Struct({ level: Schema.Literals(["error", "warning"]), text: Schema.String }),
  ),
  /** Set when the page could not be captured; the file is then absent. */
  error: Schema.optionalKey(Schema.String),
});

export const UiShootManifest = Schema.Struct({
  outDir: Schema.String,
  shots: Schema.Array(UiShootEntry),
});
export type UiShootManifest = typeof UiShootManifest.Type;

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
