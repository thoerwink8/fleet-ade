import type { EnvironmentId } from "@t3tools/contracts";
import { MonitorIcon } from "lucide-react";

import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenuButton } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const ALL_COMPUTERS = "all";

export interface SidebarEnvironmentFilterOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Sessions under 等你处理 on this computer while it is hidden. */
  readonly attentionCount: number;
}

export interface SidebarEnvironmentFilterProps {
  readonly options: ReadonlyArray<SidebarEnvironmentFilterOption>;
  readonly selectedId: EnvironmentId | null;
  readonly onSelect: (environmentId: EnvironmentId | null) => void;
}

/** Narrows the sidebar to one computer; the other computers stay connected and keep counting. */
export function SidebarEnvironmentFilter({
  options,
  selectedId,
  onSelect,
}: SidebarEnvironmentFilterProps) {
  const selected = options.find((option) => option.environmentId === selectedId) ?? null;
  const hiddenAttention = options.reduce(
    (sum, option) => (option.environmentId === selectedId ? sum : sum + option.attentionCount),
    0,
  );
  const label =
    selected === null
      ? "按电脑筛选会话，当前是所有电脑"
      : `按电脑筛选会话，当前是${selected.label}`;

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <SidebarMenuButton
                  size="icon-sm"
                  type="button"
                  aria-label={
                    selected !== null && hiddenAttention > 0
                      ? `${label}，其他电脑有 ${hiddenAttention} 个会话等你处理`
                      : label
                  }
                  data-active={selected !== null ? "true" : undefined}
                  className="relative shrink-0"
                />
              }
            />
          }
        >
          <MonitorIcon />
          {selected !== null && hiddenAttention > 0 ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs leading-none font-medium text-primary-foreground tabular-nums"
            >
              {hiddenAttention > 99 ? "99+" : hiddenAttention}
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="top">
          {selected === null ? "按电脑筛选会话" : selected.label}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" className="w-[min(16rem,var(--available-width))]">
        <MenuGroup>
          <MenuGroupLabel>电脑</MenuGroupLabel>
          <MenuRadioGroup
            value={selectedId ?? ALL_COMPUTERS}
            onValueChange={(value) =>
              onSelect(value === ALL_COMPUTERS ? null : (value as EnvironmentId))
            }
          >
            <MenuRadioItem value={ALL_COMPUTERS} closeOnClick>
              所有电脑
            </MenuRadioItem>
            {options.map((option) => (
              <MenuRadioItem key={option.environmentId} value={option.environmentId} closeOnClick>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {selectedId !== null &&
                  option.environmentId !== selectedId &&
                  option.attentionCount > 0 ? (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {option.attentionCount} 个等你处理
                    </span>
                  ) : null}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
