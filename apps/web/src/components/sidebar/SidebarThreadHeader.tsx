import { ListFilterIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  useHideKeyboardShortcutHints,
  useVisibleShortcutLabel,
} from "~/hooks/useKeyboardShortcutHints";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";

import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface SidebarThreadHeaderProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchShortcutLabel: string | null | undefined;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
}

export function SidebarThreadHeader({
  searchInputRef,
  searchShortcutLabel,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarThreadHeaderProps) {
  const visibleSearchShortcutLabel = useVisibleShortcutLabel(searchShortcutLabel);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;

  return (
    <div className="flex h-8 min-w-0 items-center gap-2 rounded-lg border border-sidebar-border/80 bg-sidebar-control-surface/90 px-3 text-row text-sidebar-foreground shadow-xs/30 transition-colors hover:border-sidebar-border hover:bg-sidebar-control-surface focus-within:border-ring/70 focus-within:bg-sidebar-control-surface focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/25">
      <SearchIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
      <SidebarInput
        ref={searchInputRef}
        nativeInput
        type="search"
        value={searchQuery}
        onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
        onKeyDown={onSearchKeyDown}
        placeholder="搜索会话"
        aria-label="搜索会话"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={resultsVisible}
        aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
        aria-activedescendant={
          activeResultExists ? `sidebar-thread-search-result-${activeSearchResultIndex}` : undefined
        }
        className="min-w-0 flex-1"
      />
      {isSearching ? (
        <Button
          type="button"
          size="xs"
          icon
          touchTarget="compact"
          variant="muted"
          className="shrink-0 max-md:-mr-2 pointer-coarse:-mr-2"
          aria-label="清除会话搜索"
          onClick={() => {
            onClearSearch();
            searchInputRef.current?.focus();
          }}
        >
          <XIcon className="size-3" />
        </Button>
      ) : visibleSearchShortcutLabel ? (
        <Kbd variant="outline">{visibleSearchShortcutLabel}</Kbd>
      ) : null}
    </div>
  );
}

export interface SidebarHeaderActionsProps {
  hasProjects: boolean;
  /** The project filter popup. It has no trigger of its own; the scope button opens it. */
  projectScope: ReactNode;
  projectScopeLabel: string;
  /** Wraps the scope button so the filter popup can anchor to it. */
  projectScopeAnchorRef: RefObject<HTMLSpanElement | null>;
  onOpenProjectScope: () => void;
  /** The computer filter; only given while two or more computers are known. */
  environmentFilter?: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadTooltipTitle?: string | undefined;
  newThreadSecondaryHint?: string | null | undefined;
}

/** Chrome of the scope button around its label: horizontal padding, icon and gap. */
const SCOPE_BUTTON_CHROME_PX = 40;
/** Below this much room the label would only show a character or two and an ellipsis. */
const MIN_USEFUL_SCOPE_LABEL_PX = 64;

/**
 * Whether the project filter button has room for a readable label. It measures the label's own
 * room: the row's width minus its other children (new-thread button, computer filter), against the
 * label's natural width from a hidden sizer.
 */
function useScopeLabelFits(
  rowRef: RefObject<HTMLDivElement | null>,
  anchorRef: RefObject<HTMLSpanElement | null>,
  sizerRef: RefObject<HTMLSpanElement | null>,
  deps: readonly unknown[],
): boolean {
  const [fits, setFits] = useState(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the label shown or hidden in step with the row's laid-out width, which only the DOM knows
  useLayoutEffect(() => {
    const row = rowRef.current;
    const container = row?.parentElement;
    if (!row || !container) return;
    const measure = () => {
      const natural = sizerRef.current?.offsetWidth ?? 0;
      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      const others = [...row.children].filter((child) => child !== anchorRef.current);
      const othersWidth =
        others.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) +
        gap * others.length;
      const room = container.clientWidth - othersWidth - SCOPE_BUTTON_CHROME_PX;
      setFits(room >= Math.min(natural, MIN_USEFUL_SCOPE_LABEL_PX));
    };
    measure();
    return observeResize(
      [container, ...[...row.children].filter((child) => child !== anchorRef.current)],
      measure,
    );
    // The caller passes what changes the row's children or the label text.
  }, deps);
  return fits;
}

export function SidebarHeaderActions({
  hasProjects,
  projectScope,
  projectScopeLabel,
  projectScopeAnchorRef,
  onOpenProjectScope,
  environmentFilter,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadTooltipTitle,
  newThreadSecondaryHint,
}: SidebarHeaderActionsProps) {
  const hideKeyboardHints = useHideKeyboardShortcutHints();
  const visibleNewThreadShortcutLabel = hideKeyboardHints ? null : newThreadShortcutLabel;
  const rowRef = useRef<HTMLDivElement>(null);
  const sizerRef = useRef<HTMLSpanElement>(null);
  const scopeLabelFits = useScopeLabelFits(rowRef, projectScopeAnchorRef, sizerRef, [
    projectScopeLabel,
    hasProjects,
    environmentFilter !== undefined,
  ]);
  const newThreadBaseTitle = newThreadTooltipTitle ?? "新建会话";
  const newThreadLabel = visibleNewThreadShortcutLabel
    ? `${newThreadBaseTitle}（${visibleNewThreadShortcutLabel}）`
    : newThreadBaseTitle;

  return (
    <div
      ref={rowRef}
      className="fa-touch-row fa-touch-row--gap-3 flex min-w-0 items-center pointer-coarse:gap-3"
    >
      {hasProjects ? (
        <span ref={projectScopeAnchorRef} className="flex min-w-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  type="button"
                  aria-label={`按项目筛选会话，当前是${projectScopeLabel}`}
                  onClick={onOpenProjectScope}
                  size="scope"
                />
              }
            >
              <ListFilterIcon />
              {/* Hidden sizer: the label's natural width, so the room check never depends on whether the label is shown. */}
              <span
                ref={sizerRef}
                aria-hidden
                className="pointer-events-none invisible absolute whitespace-nowrap"
              >
                {projectScopeLabel}
              </span>
              <span
                className={cn("pointer-events-none min-w-0 truncate", !scopeLabelFits && "hidden")}
              >
                {projectScopeLabel}
              </span>
            </TooltipTrigger>
            <TooltipPopup side="top">
              {scopeLabelFits ? "按项目筛选会话" : "按项目筛选：" + projectScopeLabel}
            </TooltipPopup>
          </Tooltip>
          {projectScope}
        </span>
      ) : null}
      {environmentFilter}
      <SidebarHeaderIconButton
        label="新建会话"
        tooltip={
          newThreadSecondaryHint && !hideKeyboardHints ? (
            <span className="flex flex-col gap-0.5">
              <span>{newThreadLabel}</span>
              <span className="text-muted-foreground">{newThreadSecondaryHint}</span>
            </span>
          ) : (
            newThreadLabel
          )
        }
        disabled={newThreadDisabled}
        onClick={onNewThread}
      >
        <SquarePenIcon />
      </SidebarHeaderIconButton>
    </div>
  );
}

function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SidebarMenuButton
            size="icon-sm"
            type="button"
            aria-label={label}
            {...rest}
            className={cn("relative shrink-0", className)}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
