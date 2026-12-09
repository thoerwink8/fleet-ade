import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";

import { useTheme } from "../hooks/useTheme";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const APPEARANCE_OPTIONS = [
  { mode: "system", label: "跟随系统", icon: MonitorIcon },
  { mode: "light", label: "浅色", icon: SunIcon },
  { mode: "dark", label: "深色", icon: MoonIcon },
] as const;

export function notifyAppearanceSaveFailure(): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "无法保存外观选择",
      description: "请重试。",
    }),
  );
}

export function useCommandPaletteAppearanceItems() {
  const { appearanceMode, setAppearanceMode } = useTheme();

  const changeAppearanceItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-appearance",
    searchTerms: ["change appearance", "light", "dark", "system", "mode", "toggle"],
    title: "切换外观",
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "appearance.cycle",
    groups: [
      {
        value: "appearance",
        label: "切换外观",
        items: APPEARANCE_OPTIONS.map(({ mode, label, icon: Icon }) => ({
          kind: "action",
          value: `appearance:${mode}`,
          title: label,
          searchTerms: [label, "appearance", "mode"],
          icon: <Icon className={ITEM_ICON_CLASS} />,
          titleTrailingContent:
            appearanceMode === mode ? <span className="st">当前</span> : undefined,
          run: async () => {
            if (!setAppearanceMode(mode)) notifyAppearanceSaveFailure();
          },
        })),
      },
    ],
  };

  return { changeAppearanceItem };
}
