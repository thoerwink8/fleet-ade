import type { ContextMenuItem } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";

import type { ThreadMoveTarget } from "./threadProjectMove.logic";

export const MOVE_TO_PROJECT_PREFIX = "move-to-project:";

export type ThreadActionMenuId =
  | "find"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "turn-into-project"
  | "move-to-project"
  | `move-to-project:${string}`
  | "project-settings"
  | "pin"
  | "unpin"
  | "mark-commander"
  | "unmark-commander"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "dismiss-attention"
  | "export-markdown"
  | "open-in-new-window"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(options: {
  readonly hasPath: boolean;
  readonly hasBranch: boolean;
  readonly hasProject: boolean;
}): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: "复制",
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath ? [{ id: "copy-path" as const, label: "路径", icon: "folder" }] : []),
        ...(options.hasBranch
          ? [{ id: "copy-branch" as const, label: "分支", icon: "git-branch" }]
          : []),
      ],
    },
    ...(options.hasProject
      ? [{ id: "project-settings" as const, label: "项目设置", icon: "settings" }]
      : []),
    {
      id: "discard",
      label: "丢弃草稿",
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export type ThreadActionMenuSurface = "sidebar" | "chat-header";

export interface CommanderConfigSettings {
  readonly commanderInstructions?: string | null | undefined;
  readonly dispatchCommanderModelSelection?: unknown | null | undefined;
  readonly dispatchCodeModelSelection?: unknown | null | undefined;
  readonly dispatchReviewModelSelection?: unknown | null | undefined;
  readonly dispatchReadonlyModelSelection?: unknown | null | undefined;
  readonly dispatchPlanModelSelection?: unknown | null | undefined;
  readonly dispatchConcurrencyLimit?: number | null | undefined;
  readonly dispatchTimeoutMs?: number | null | undefined;
  readonly dispatchStopOnTimeout?: boolean | null | undefined;
}

export function hasCommanderDispatchConfig(
  settings: CommanderConfigSettings | null | undefined,
): boolean {
  if (!settings) return false;
  return (
    (settings.commanderInstructions?.trim().length ?? 0) > 0 ||
    settings.dispatchCommanderModelSelection != null ||
    settings.dispatchCodeModelSelection != null ||
    settings.dispatchReviewModelSelection != null ||
    settings.dispatchReadonlyModelSelection != null ||
    settings.dispatchPlanModelSelection != null ||
    settings.dispatchConcurrencyLimit != null ||
    settings.dispatchTimeoutMs != null ||
    settings.dispatchStopOnTimeout === true
  );
}

export function shouldShowCommanderMenuAction(input: {
  readonly commanderSupported: boolean;
  readonly isCommander: boolean;
  readonly hasAnyCommanderThread: boolean;
  readonly hasCommanderConfig: boolean;
}): boolean {
  return (
    input.commanderSupported &&
    (input.isCommander || input.hasAnyCommanderThread || input.hasCommanderConfig)
  );
}

export interface ThreadActionMenuState {
  readonly surface: ThreadActionMenuSurface;
  readonly canOperate: boolean;
  readonly canFind?: boolean;
  readonly canExport?: boolean;
  /** The entry's label; absent where the thread cannot open in a window of its own. */
  readonly newWindowLabel?: string;
  readonly branch: string | null;
  readonly projectFilter: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
  readonly isPinned: boolean;
  readonly isCommander?: boolean | undefined;
  readonly hasAnyCommanderThread?: boolean | undefined;
  readonly hasCommanderConfig?: boolean | undefined;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly commander?: boolean | undefined;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Other projects the thread can move to; empty or absent hides the entry. */
  readonly moveTargets?: ReadonlyArray<ThreadMoveTarget>;
  /** In "等你处理" with a non-blocking reason; blocking entries leave only when resolved. */
  readonly attentionDismissible?: boolean;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "open-in-new-window",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "dismiss-attention",
    "export-markdown",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const showCommanderAction = shouldShowCommanderMenuAction({
    commanderSupported: state.supports.commander === true,
    isCommander: state.isCommander === true,
    hasAnyCommanderThread: state.hasAnyCommanderThread === true,
    hasCommanderConfig: state.hasCommanderConfig === true,
  });
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    // Chat-header only: opens in-conversation find bar for the active chat.
    ...(state.surface === "chat-header" && state.canFind
      ? [{ id: "find" as const, label: "在会话中查找", icon: "text-search" }]
      : []),
    ...(state.newWindowLabel !== undefined
      ? [{ id: "open-in-new-window" as const, label: state.newWindowLabel, icon: "app-window" }]
      : []),
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: `在 ${state.branch} 分支新建会话`,
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: "取消置顶会话", icon: "pin-off" }
            : { id: "pin" as const, label: "置顶会话", icon: "pin" },
        ]
      : []),
    ...(showCommanderAction
      ? [
          state.isCommander
            ? { id: "unmark-commander" as const, label: "取消指挥", icon: "flag-off" }
            : { id: "mark-commander" as const, label: "标成指挥", icon: "flag" },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? { id: "unsettle" as const, label: "取消完成", icon: "circle-check" }
            : { id: "settle" as const, label: "标为完成", icon: "circle-check" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: "取消暂缓", icon: "clock" }
            : {
                id: "snooze" as const,
                label: "暂缓",
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: preset.label,
                    detail: preset.whenLabel,
                  })),
                  {
                    id: "snooze:custom" as const,
                    label: "自定义…",
                    separatorBefore: state.snoozePresets.length > 0,
                  },
                ],
              },
        ]
      : []),
    { id: "rename", label: "重命名会话", icon: "pencil", separatorBefore: true },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle ? "正在重新生成…" : "重新生成标题",
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    { id: "mark-unread", label: "标为未读", icon: "mail-open" },
    ...(state.attentionDismissible
      ? [{ id: "dismiss-attention" as const, label: "移出等你处理", icon: "bell-off" }]
      : []),
    // Sidebar only: scopes the sidebar thread list to the thread's project.
    ...(state.surface === "sidebar" && state.projectFilter !== null
      ? [
          {
            id: "filter-by-project" as const,
            label: state.projectFilter.isActive
              ? "显示所有项目"
              : `按 ${state.projectFilter.label} 筛选`,
            icon: "folder-tree",
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: "转换为项目",
            icon: "folder-plus",
            disabled: state.isRunning,
            ...(state.isRunning ? { detail: "运行中，请先停止" } : {}),
          },
        ]
      : []),
    ...(state.moveTargets && state.moveTargets.length > 0
      ? [
          {
            id: "move-to-project" as const,
            label: "挪到其他项目",
            icon: "folder-input",
            disabled: state.isRunning,
            ...(state.isRunning
              ? { detail: "运行中，请先停止" }
              : {
                  children: state.moveTargets.map((target) => ({
                    id: `${MOVE_TO_PROJECT_PREFIX}${target.projectId}` as const,
                    label: target.label,
                    ...(target.detail === undefined ? {} : { detail: target.detail }),
                  })),
                }),
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: "自动标为完成",
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: "跟随设置",
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: "从不",
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    ...(state.canExport
      ? [
          {
            id: "export-markdown" as const,
            label: "导出为 Markdown",
            icon: "download",
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy",
      label: "复制",
      icon: "copy",
      separatorBefore: !state.canExport,
      children: [
        { id: "copy-path", label: "路径", icon: "folder" },
        ...(state.branch
          ? [{ id: "copy-branch" as const, label: "分支", icon: "git-branch" }]
          : []),
        { id: "copy-thread", label: "会话", icon: "message-square" },
        { id: "copy-thread-id", label: "会话 ID", icon: "hash" },
      ],
    },
    { id: "project-settings", label: "项目设置", icon: "settings" },
    {
      id: "archive",
      label: "归档会话",
      icon: "archive",
      disabled: state.isRunning,
      ...(state.isRunning ? { detail: "运行中，请先停止" } : {}),
      separatorBefore: true,
    },
    {
      id: "delete",
      label: "删除",
      destructive: true,
      icon: "trash",
    },
  ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id)
          ? {
              ...item,
              disabled: true,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}
