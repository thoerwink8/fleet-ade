import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";

import { shortcutConflictKey, shortcutKeyFromEvent, formatShortcutLabel } from "../../keybindings";
import { isMacPlatform } from "../../lib/utils";
import { isDesktopOnlyCommand } from "../../desktopSummonShortcut.logic";
import { openInNewWindowLabel } from "../../threadWindow";
import { METRIC_OPTIONS, WINDOW_OPTIONS } from "../usage/usageShortcuts";

// Rank every usage command; mixing rank and alphabetical comparisons makes order input-dependent.
const usageCommandOrder = new Map<KeybindingCommand, number>(
  [
    "usage.open" as const,
    ...[...METRIC_OPTIONS, ...WINDOW_OPTIONS].map((option) => option.command),
  ].map((command, index) => [command, index]),
);

const firstUsageCommand = METRIC_OPTIONS[0].command;

function compareCommands(
  left: KeybindingCommand,
  right: KeybindingCommand,
  key: (command: KeybindingCommand) => string,
): number {
  const leftRank = usageCommandOrder.get(left);
  const rightRank = usageCommandOrder.get(right);
  if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
  return key(leftRank === undefined ? left : firstUsageCommand).localeCompare(
    key(rightRank === undefined ? right : firstUsageCommand),
  );
}

export type KeybindingSource = "Default" | "Custom" | "Project";

export interface KeybindingRow {
  readonly id: string;
  readonly command: KeybindingCommand;
  readonly key: string;
  readonly when: string;
  readonly source: KeybindingSource;
  readonly defaultKey: string | null;
  readonly defaultWhen: string;
  readonly binding: ResolvedKeybindingRule;
  readonly conflicts: ReadonlyArray<string>;
}

export type WhenVariableOption = string;
export type KeybindingCommandOption = KeybindingCommand;

const CORE_WHEN_VARIABLES = [
  "terminalFocus",
  "terminalOpen",
  "isWeb",
  "isDesktop",
  "true",
  "false",
] as const;

const DEFAULT_WHEN_VARIABLES = new Set<string>(CORE_WHEN_VARIABLES);
for (const binding of DEFAULT_RESOLVED_KEYBINDINGS) {
  collectWhenIdentifiersFromNode(binding.whenAst, DEFAULT_WHEN_VARIABLES);
}

export const DEFAULT_WHEN_VARIABLE =
  [...DEFAULT_WHEN_VARIABLES].find(
    (identifier) => identifier !== "true" && identifier !== "false",
  ) ?? "terminalFocus";
const KNOWN_WHEN_VARIABLES = new Set(DEFAULT_WHEN_VARIABLES);

export function shortcutToKeybindingInput(shortcut: KeybindingShortcut): string {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("mod");
  if (shortcut.metaKey) parts.push("meta");
  if (shortcut.ctrlKey) parts.push("ctrl");
  if (shortcut.altKey) parts.push("alt");
  if (shortcut.shiftKey) parts.push("shift");
  parts.push(shortcut.key === " " ? "space" : shortcut.key === "escape" ? "esc" : shortcut.key);
  return parts.join("+");
}
export function keybindingInputValue(value: string): string {
  const shortcut = parseKeybindingShortcut(value);
  return shortcut ? shortcutToKeybindingInput(shortcut) : value;
}
export function keybindingDraftDisplay(value: string, platform = navigator.platform): string {
  if (value.length === 0) return "";
  const shortcut = parseKeybindingShortcut(value);
  return shortcut ? formatShortcutLabel(shortcut, platform) : value;
}

export function whenAstToExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${wrapWhenExpression(node.node)}`;
    case "and":
      return `${wrapWhenExpression(node.left)} && ${wrapWhenExpression(node.right)}`;
    case "or":
      return `${wrapWhenExpression(node.left)} || ${wrapWhenExpression(node.right)}`;
  }
}

export function whenNodeRemoveLabel(node: KeybindingWhenNode, depth: number): string {
  if (depth === 0) return "清除所有条件";
  if (node.type === "identifier" || (node.type === "not" && node.node.type === "identifier")) {
    return "移除条件";
  }
  return "移除条件组及其条件";
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

const WHEN_IDENTIFIER_LABELS: Readonly<Record<string, string>> = {
  terminalFocus: "焦点在终端",
  terminalOpen: "终端已打开",
  rightPanelOpen: "右侧面板已打开",
  rightPanelFocus: "焦点在右侧面板",
  composerFocus: "焦点在输入框",
  editableFocus: "焦点在可编辑区域",
  modelPickerOpen: "模型选择器已打开",
  turnRunning: "任务正在运行",
  draftThreadRoute: "在草稿会话页",
  usagePageOpen: "用量页已打开",
  isWeb: "网页端",
  isDesktop: "桌面端",
  true: "始终",
  false: "从不",
};

function whenDisplayAst(node: KeybindingWhenNode): string {
  switch (node.type) {
    case "identifier":
      return WHEN_IDENTIFIER_LABELS[node.name] ?? node.name;
    case "not": {
      const inner = whenDisplayAst(node.node);
      return node.node.type === "identifier" ? `非${inner}` : `非（${inner}）`;
    }
    case "and":
      return `${whenDisplayAst(node.left)}，且${whenDisplayAst(node.right)}`;
    case "or":
      return `${whenDisplayAst(node.left)}，或${whenDisplayAst(node.right)}`;
  }
}

/** Human-readable rendering of a `when` expression; raw text stays in the editor. */
export function whenDisplayLabel(expression: string): string {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return "始终";
  const ast = parseKeybindingWhenExpression(trimmed);
  if (!ast) return trimmed;
  return whenDisplayAst(ast);
}

export function parseWhenExpressionDraft(
  expression: string,
): { ok: true; value: KeybindingWhenNode | undefined } | { ok: false; message: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };

  const ast = parseKeybindingWhenExpression(trimmed);
  if (!ast) {
    return {
      ok: false,
      message: "请使用变量、!、&&、|| 和括号编写表达式。",
    };
  }

  return { ok: true, value: ast };
}

function sourceForBinding(binding: ResolvedKeybindingRule): KeybindingSource {
  if (String(binding.command).startsWith("script.")) {
    return "Project";
  }

  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);
  const isDefault = DEFAULT_RESOLVED_KEYBINDINGS.some(
    (entry) =>
      entry.command === binding.command &&
      shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
      whenAstToExpression(entry.whenAst) === bindingWhen,
  );

  return isDefault ? "Default" : "Custom";
}

function defaultBindingForBinding(
  binding: ResolvedKeybindingRule,
): ResolvedKeybindingRule | undefined {
  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);

  return (
    DEFAULT_RESOLVED_KEYBINDINGS.find(
      (entry) =>
        entry.command === binding.command &&
        shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
        whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
    DEFAULT_RESOLVED_KEYBINDINGS.find(
      (entry) =>
        entry.command === binding.command && whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
    DEFAULT_RESOLVED_KEYBINDINGS.find((entry) => entry.command === binding.command)
  );
}

function keybindingRowId(command: KeybindingCommand, key: string, when: string): string {
  return `${command}\u0000${key}\u0000${when}`;
}

function conflictsWithWhen(leftWhen: string, rightWhen: string): boolean {
  return leftWhen.length === 0 || rightWhen.length === 0 || leftWhen === rightWhen;
}

export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
  platform = navigator.platform,
): ReadonlyArray<string> {
  if (input.key.trim().length === 0) return [];
  const shortcut = parseKeybindingShortcut(input.key);
  if (!shortcut) return [];
  // Compare resolved chords so mod+k and ctrl+k collide where mod is Ctrl.
  const conflictKey = shortcutConflictKey(shortcut, platform);
  const conflicts: Array<string> = [];
  for (const candidate of rows) {
    if (
      candidate.id !== input.rowId &&
      shortcutConflictKey(candidate.binding.shortcut, platform) === conflictKey &&
      conflictsWithWhen(candidate.when, input.when)
    ) {
      conflicts.push(commandLabel(candidate.command));
    }
  }
  return [...new Set(conflicts)].toSorted();
}

export interface KeybindingGroup {
  readonly id: string;
  readonly title: string;
  readonly rows: ReadonlyArray<KeybindingRow>;
}

const KEYBINDING_GROUPS = [
  {
    id: "navigation",
    title: "导航",
    prefixes: [
      "sidebar",
      "rightPanel",
      "commandPalette",
      "shortcutCheatsheet",
      "filePicker",
      "projectSearch",
      "editor",
    ],
  },
  { id: "threads", title: "会话", prefixes: ["thread", "chat", "pullRequest"] },
  { id: "composer", title: "输入框", prefixes: ["composer", "modelPicker"] },
  { id: "terminal", title: "终端", prefixes: ["terminal"] },
  { id: "diff", title: "差异", prefixes: ["diff"] },
  { id: "appearance", title: "外观", prefixes: ["theme", "appearance"] },
  { id: "scripts", title: "项目脚本", prefixes: ["script"] },
  { id: "window", title: "窗口", prefixes: ["window"] },
] as const;
const OTHER_KEYBINDING_GROUP = { id: "other", title: "其他" } as const;

function keybindingGroupFor(command: KeybindingCommand): { id: string; title: string } {
  const prefix = String(command).split(".")[0] ?? "";
  return (
    KEYBINDING_GROUPS.find((group) => (group.prefixes as ReadonlyArray<string>).includes(prefix)) ??
    OTHER_KEYBINDING_GROUP
  );
}

export function groupKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingGroup> {
  const rowsByGroup = new Map<string, Array<KeybindingRow>>();
  for (const row of rows) {
    const group = keybindingGroupFor(row.command);
    const bucket = rowsByGroup.get(group.id);
    if (bucket) bucket.push(row);
    else rowsByGroup.set(group.id, [row]);
  }
  return [...KEYBINDING_GROUPS, OTHER_KEYBINDING_GROUP].flatMap((group) => {
    const groupRows = rowsByGroup.get(group.id);
    return groupRows ? [{ id: group.id, title: group.title, rows: groupRows }] : [];
  });
}

export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
): ReadonlyArray<KeybindingRow> {
  const rowsById = new Map<string, KeybindingRow>();
  for (const binding of keybindings) {
    const defaultBinding = defaultBindingForBinding(binding);
    const key = shortcutToKeybindingInput(binding.shortcut);
    const when = whenAstToExpression(binding.whenAst);
    const id = keybindingRowId(binding.command, key, when);
    rowsById.set(id, {
      id,
      command: binding.command,
      key,
      when,
      source: sourceForBinding(binding),
      defaultKey: defaultBinding ? shortcutToKeybindingInput(defaultBinding.shortcut) : null,
      defaultWhen: whenAstToExpression(defaultBinding?.whenAst),
      binding,
      conflicts: [],
    });
  }
  const rows = [...rowsById.values()];

  const rowsWithConflicts = rows.map((row) => {
    const conflicts = keybindingConflictLabels(
      rows,
      {
        rowId: row.id,
        key: row.key,
        when: row.when,
      },
      platform,
    );
    return conflicts.length > 0
      ? Object.assign({}, row, { conflicts: [...new Set(conflicts)].toSorted() })
      : row;
  });

  rowsWithConflicts.sort((left, right) => {
    const commandCompare = compareCommands(left.command, right.command, (command) => command);
    if (commandCompare !== 0) return commandCompare;
    return left.key.localeCompare(right.key);
  });

  return rowsWithConflicts;
}

export function filterKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
  query: string,
): ReadonlyArray<KeybindingRow> {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) return rows;
  return rows.filter((row) => {
    return (
      row.command.toLowerCase().includes(normalizedQuery) ||
      commandLabel(row.command).toLowerCase().includes(normalizedQuery) ||
      row.key.toLowerCase().includes(normalizedQuery) ||
      row.when.toLowerCase().includes(normalizedQuery) ||
      row.source.toLowerCase().includes(normalizedQuery)
    );
  });
}

function collectWhenIdentifiersFromNode(
  node: KeybindingWhenNode | undefined,
  identifiers: Set<string>,
): void {
  if (!node) return;
  switch (node.type) {
    case "identifier":
      identifiers.add(node.name);
      return;
    case "not":
      collectWhenIdentifiersFromNode(node.node, identifiers);
      return;
    case "and":
    case "or":
      collectWhenIdentifiersFromNode(node.left, identifiers);
      collectWhenIdentifiersFromNode(node.right, identifiers);
      return;
  }
}

export function isKnownWhenVariable(identifier: string): boolean {
  return KNOWN_WHEN_VARIABLES.has(identifier);
}

export function unknownWhenVariables(node: KeybindingWhenNode | undefined): ReadonlyArray<string> {
  const identifiers = new Set<string>();
  collectWhenIdentifiersFromNode(node, identifiers);
  return [...identifiers].filter((identifier) => !isKnownWhenVariable(identifier)).toSorted();
}

export function buildWhenVariableOptions(): ReadonlyArray<WhenVariableOption> {
  return [...KNOWN_WHEN_VARIABLES].toSorted((left, right) => {
    const leftCoreIndex = CORE_WHEN_VARIABLES.indexOf(left as (typeof CORE_WHEN_VARIABLES)[number]);
    const rightCoreIndex = CORE_WHEN_VARIABLES.indexOf(
      right as (typeof CORE_WHEN_VARIABLES)[number],
    );
    if (leftCoreIndex !== -1 || rightCoreIndex !== -1) {
      return (
        (leftCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : leftCoreIndex) -
        (rightCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : rightCoreIndex)
      );
    }
    return left.localeCompare(right);
  });
}

export function buildKeybindingCommandOptions(
  keybindings: ResolvedKeybindingsConfig,
  options: { readonly desktop: boolean } = { desktop: true },
): ReadonlyArray<KeybindingCommandOption> {
  const commands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
  for (const binding of keybindings) {
    commands.add(binding.command);
  }
  if (!options.desktop) {
    for (const command of commands) {
      if (isDesktopOnlyCommand(command)) commands.delete(command);
    }
  }
  return [...commands].toSorted((left, right) => compareCommands(left, right, commandLabel));
}

const COMMAND_LABELS: Readonly<Record<string, string>> = {
  "workspace.focusNext": "聚焦下一个面板区域",
  "workspace.focusPrevious": "聚焦上一个面板区域",
  "sidebar.toggle": "侧边栏：开关",
  "navigation.back": "导航：后退",
  "navigation.forward": "导航：前进",
  "terminal.toggle": "终端：开关",
  "terminal.split": "终端：左右分屏",
  "terminal.splitVertical": "终端：上下分屏",
  "terminal.new": "终端：新建",
  "terminal.close": "终端：关闭",
  "rightPanel.toggle": "右侧面板：开关",
  "rightPanel.new": "右侧面板：新建",
  "threadPanel.toggle": "会话面板：开关",
  "rightPanel.toggleMaximized": "右侧面板：最大化或还原",
  "rightPanel.close": "右侧面板：关闭",
  "view.reopenClosed": "重新打开最近关闭的会话或标签页",
  "window.summon": "窗口：唤起到前台（全局快捷键）",
  "pullRequest.copyNumber": "PR：复制编号",
  "diff.toggle": "差异：开关",
  "commandPalette.toggle": "命令面板：开关",
  "filePicker.toggle": "文件选择器：开关",
  "projectSearch.toggle": "项目搜索：开关",
  "usage.open": "用量：打开",
  "fleet.open": "机群：打开",
  "theme.select": "主题：选择",
  "appearance.cycle": "外观：循环切换",
  "composer.stash": "输入框：暂存",
  "composer.sendAlternate": "输入框：用另一种方式发送（排队／立即发送）",
  "composer.sendBackground": "输入框：在后台启动",
  "composer.sendAndNewThread": "输入框：发送并新建会话",
  "composer.sendAndNextWaiting": "输入框：发送并跳到下一个等你处理的会话",
  "composer.host": "输入框：切换电脑",
  "composer.cycleHost": "输入框：循环切换电脑",
  "composer.effort": "输入框：切换推理强度",
  "composer.increaseEffort": "输入框：提高推理强度",
  "composer.decreaseEffort": "输入框：降低推理强度",
  "composer.mode": "输入框：切换模式",
  "composer.workspace": "输入框：切换目录",
  "composer.previousWorktree": "输入框：上一个工作树",
  "composer.branch": "输入框：切换分支",
  "chat.new": "新建会话",
  "chat.newLocal": "新建本地会话",
  "chat.newWithoutProject": "新建无项目会话",
  "chat.find": "会话：查找",
  "editor.openFavorite": "编辑器：打开收藏",
  "usage.cost": "用量：费用",
  "usage.tokens": "用量：词元",
  "usage.limits": "用量：限制",
  "usage.period.day": "用量：过去 24 小时",
  "usage.period.week": "用量：7 天",
  "usage.period.month": "用量：30 天",
  "usage.period.quarter": "用量：90 天",
  "modelPicker.toggle": "模型选择器：开关",
  "modelPicker.previousProvider": "模型选择器：上一个智能体",
  "modelPicker.nextProvider": "模型选择器：下一个智能体",
  "thread.stop": "会话：停止",
  "thread.steerQueuedMessage": "排队：立即发送第一条排队消息",
  "thread.editQueuedMessage": "排队：编辑最后一条排队消息",
  "thread.previous": "会话：上一个",
  "thread.next": "会话：下一个",
  "thread.copyReference": "PR：复制链接或会话",
  "thread.openInNewWindow": "会话：在新窗口打开",
  "thread.settle": "会话：标为完成",
  "thread.pin": "会话：置顶",
  "thread.regenerateTitle": "会话：重新生成标题",
  "thread.undo": "会话：撤销",
  "thread.commander": "标成或取消指挥",
  "shortcutCheatsheet.toggle": "快捷键速查",
};

export function commandLabel(command: KeybindingCommand): string {
  // The web app opens a tab, not a window, and the label names what the key does there.
  if (String(command) === "thread.openInNewWindow") return `会话：${openInNewWindowLabel()}`;
  const explicit = COMMAND_LABELS[String(command)];
  if (explicit) return explicit;
  const usageMetric = METRIC_OPTIONS.find((option) => option.command === command);
  if (usageMetric) return `用量：${usageMetric.label}`;
  const usagePeriod = WINDOW_OPTIONS.find((option) => option.command === command);
  if (usagePeriod) return `用量：周期：${usagePeriod.label}`;
  const raw = String(command);
  if (/^(thread|modelPicker)\.jump\.\d+$/.test(raw)) {
    const [prefix, , n] = raw.split(".");
    return prefix === "thread" ? `会话：跳到第 ${n} 条` : `模型选择器：跳到第 ${n} 个智能体`;
  }
  if (raw.startsWith("script.") && raw.endsWith(".run")) {
    return `运行脚本：${titleCaseCommandSegment(raw.slice("script.".length, -".run".length))}`;
  }
  return raw;
}

function titleCaseCommandSegment(segment: string): string {
  const words: Array<string> = [];
  for (const part of segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/)) {
    if (part.length > 0) {
      words.push(part.slice(0, 1).toUpperCase() + part.slice(1));
    }
  }
  return words.join(" ");
}

function recordedLayoutShortcutKey(
  event: Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "altKey">,
): string {
  const physicalKey = shortcutKeyFromEvent(event);
  const layoutKey = event.key.toLowerCase();
  if (event.altKey || layoutKey.length !== 1) return physicalKey;
  // Normalize only US shifted glyphs at their US position. Other layouts can
  // produce the same glyph without Shift or at a different position.
  const unshiftedKey = event.shiftKey ? US_SHIFTED_TO_UNSHIFTED_KEYS.get(layoutKey) : undefined;
  return unshiftedKey === physicalKey ? physicalKey : layoutKey;
}

function normalizeShortcutKeyToken(key: string): string | null {
  const normalized = key.toLowerCase();
  if (
    normalized === "meta" ||
    normalized === "control" ||
    normalized === "ctrl" ||
    normalized === "shift" ||
    normalized === "alt" ||
    normalized === "option"
  ) {
    return null;
  }
  if (normalized === " ") return "space";
  if (normalized === "escape") return "esc";
  if (normalized === "arrowup") return "arrowup";
  if (normalized === "arrowdown") return "arrowdown";
  if (normalized === "arrowleft") return "arrowleft";
  if (normalized === "arrowright") return "arrowright";
  if (normalized.length === 1) return normalized;
  if (/^f\d{1,2}$/.test(normalized)) return normalized;
  if (normalized === "enter" || normalized === "tab" || normalized === "backspace") {
    return normalized;
  }
  if (normalized === "delete" || normalized === "home" || normalized === "end") {
    return normalized;
  }
  if (normalized === "pageup" || normalized === "pagedown") return normalized;
  return null;
}

export function keybindingFromKeyboardEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  platform: string,
  options?: {
    readonly layoutCharacter?: boolean;
  },
): string | null {
  const keyToken = normalizeShortcutKeyToken(
    options?.layoutCharacter ? recordedLayoutShortcutKey(event) : shortcutKeyFromEvent(event),
  );
  if (!keyToken) return null;

  const parts: string[] = [];
  if (isMacPlatform(platform)) {
    if (event.metaKey) parts.push("mod");
    if (event.ctrlKey) parts.push("ctrl");
  } else {
    if (event.ctrlKey) parts.push("mod");
    if (event.metaKey) parts.push("meta");
  }
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  parts.push(keyToken);
  return parts.join("+");
}
