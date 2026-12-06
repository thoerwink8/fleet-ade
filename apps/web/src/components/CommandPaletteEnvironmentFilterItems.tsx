import { MonitorIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { useEnvironmentIdentities } from "../state/environments";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { resolveSidebarEnvironmentFilter } from "./Sidebar.logic";

/** 按电脑筛选会话: lists one computer's sessions in the sidebar. Absent with fewer than two computers. */
export function useCommandPaletteEnvironmentFilterItem(): CommandPaletteSubmenuItem | null {
  const environments = useEnvironmentIdentities();
  const stored = useClientSettings((s) => s.sidebarEnvironmentFilter);
  if (environments.length < 2) return null;
  const selectedId = resolveSidebarEnvironmentFilter({
    stored,
    environmentIds: environments.map((environment) => environment.environmentId),
  });
  const choices = [
    { id: null, label: "所有电脑" },
    ...environments.map((environment) => ({
      id: environment.environmentId,
      label: environment.label,
    })),
  ];
  return {
    kind: "submenu",
    value: "action:filter-environment",
    searchTerms: ["filter computer", "environment", "machine", "sidebar", "筛选", "电脑"],
    title: "按电脑筛选会话",
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: "environment-filter",
        label: "按电脑筛选会话",
        items: choices.map(({ id, label }) => ({
          kind: "action",
          value: id === null ? "environment-filter:all" : `environment-filter:${id}`,
          title: label,
          searchTerms: [label, "computer", "environment"],
          icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
          titleTrailingContent: selectedId === id ? <span className="st">当前</span> : undefined,
          run: async () => {
            await updateClientSettings({ sidebarEnvironmentFilter: id });
          },
        })),
      },
    ],
  };
}
