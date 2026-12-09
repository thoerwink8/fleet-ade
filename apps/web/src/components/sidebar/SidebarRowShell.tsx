import { EllipsisIcon } from "lucide-react";
import type {
  ComponentPropsWithoutRef,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  Ref,
} from "react";
import { useRef } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeColumnLabel } from "../../timestampFormat";
import { isContextMenuRestoringFocus } from "../../contextMenuFallback";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * Subscribes to the minute tick itself, so only the label re-renders each minute.
 * The minute is passed as the clock so it is the formatter's input.
 */
export function SidebarRelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  return props.timestamp === null
    ? null
    : formatRelativeTimeColumnLabel(props.timestamp, Date.parse(`${nowMinute}:00.000Z`));
}

/**
 * Compact 24px row icon button styled by `.fa-icon-btn` and expanded to an accessible
 * coarse-pointer hit area by `.fa-touch` inside `.fa-touch-row`.
 */
export function SidebarRowIconButton(props: {
  label: string;
  tooltip: string;
  onClick: (event: ReactMouseEvent) => void;
  onPointerDown?: (event: ReactPointerEvent) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={props.label}
            onClick={props.onClick}
            onDoubleClick={(event) => event.stopPropagation()}
            onPointerDown={props.onPointerDown}
            className={cn("fa-icon-btn fa-touch", props.className)}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.tooltip}</TooltipPopup>
    </Tooltip>
  );
}

type SidebarRowLiAttrs = Omit<ComponentPropsWithoutRef<"li">, "ref" | "className"> & {
  [key: `data-${string}`]: string | undefined;
};

/**
 * Shared `.fa-trow` row shell used by both sidebar thread rows and sidebar draft rows.
 * Owns the row height, hover/selected/focus styling, touch-row action spacing,
 * and the lazy details card (`TooltipPopup variant="panel"`).
 */
export function SidebarRowShell({
  liRef,
  liClassName,
  liProps,
  rowRef,
  rowKey,
  navigationParent,
  testId,
  ariaLabel,
  ariaCurrent,
  selected,
  busy,
  rowClassName,
  onClick,
  onDoubleClick,
  onKeyDown,
  onContextMenu,
  tooltipDisabled,
  detailsOpen,
  onDetailsOpenChange,
  detailsLabel,
  details,
  lead,
  body,
  endClassName,
  endOverride,
  endPrefix,
  meta,
  actions,
  endSuffix,
  nested,
}: {
  liRef?: Ref<HTMLLIElement> | undefined;
  liClassName?: string | undefined;
  liProps?: SidebarRowLiAttrs | undefined;
  rowRef?: Ref<HTMLDivElement> | undefined;
  rowKey: string;
  navigationParent?: string | undefined;
  testId?: string | undefined;
  ariaLabel: string;
  ariaCurrent?: "page" | undefined;
  selected?: boolean | undefined;
  busy?: boolean | undefined;
  rowClassName?: string | undefined;
  onClick?: ((event: ReactMouseEvent) => void) | undefined;
  onDoubleClick?: ((event: ReactMouseEvent) => void) | undefined;
  onKeyDown?: ((event: ReactKeyboardEvent) => void) | undefined;
  onContextMenu?: ((event: ReactMouseEvent) => void) | undefined;
  tooltipDisabled?: boolean | undefined;
  detailsOpen: boolean;
  onDetailsOpenChange: (open: boolean) => void;
  detailsLabel: string;
  details: ReactNode;
  lead: ReactNode;
  body: ReactNode;
  endClassName?: string | undefined;
  endOverride?: ReactNode | null | undefined;
  endPrefix?: ReactNode | undefined;
  meta?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  endSuffix?: ReactNode | undefined;
  /** Rows listed under this one. They sit in its list item, so the pair moves as one. */
  nested?: ReactNode | undefined;
}) {
  // Focus a closing menu hands back is not the user arriving on the row, so it must not open the card.
  const focusFromMenuRef = useRef(false);
  return (
    <li
      ref={liRef}
      {...liProps}
      className={cn(
        "list-none [content-visibility:auto] [contain-intrinsic-size:auto_32px]",
        liClassName,
      )}
    >
      <Tooltip
        disabled={tooltipDisabled}
        open={detailsOpen}
        onOpenChange={(open, details) => {
          if (open && details.reason === "trigger-focus" && focusFromMenuRef.current) {
            details.cancel();
            return;
          }
          onDetailsOpenChange(open);
        }}
      >
        <TooltipTrigger
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-sidebar-row={rowKey}
              data-sidebar-parent={navigationParent}
              aria-label={ariaLabel}
              aria-current={ariaCurrent}
              aria-selected={selected || undefined}
              data-testid={testId}
              aria-busy={busy || undefined}
              className={cn("fa-trow fa-trow--1 w-full text-left select-none", rowClassName)}
              onFocus={() => {
                focusFromMenuRef.current = isContextMenuRestoringFocus();
              }}
              onClick={onClick}
              onDoubleClick={onDoubleClick}
              onKeyDown={onKeyDown}
              onContextMenu={onContextMenu}
            />
          }
        >
          <span className="lead">{lead}</span>
          <div className="min-w-0">{body}</div>
          <span className={cn("end", endClassName)}>
            {endOverride != null ? (
              endOverride
            ) : (
              <>
                {endPrefix}
                <span className="tm">{meta}</span>
                <span className="acts fa-touch-row fa-touch-row--gap-2 pointer-coarse:gap-2">
                  {actions}
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={detailsLabel}
                    className="fa-icon-btn ade-trow-details fa-touch"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onDetailsOpenChange(true);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <EllipsisIcon className="size-4" />
                  </button>
                </span>
                {endSuffix}
              </>
            )}
          </span>
        </TooltipTrigger>
        <TooltipPopup variant="panel" side="right" align="start" sideOffset={8}>
          {detailsOpen ? details : null}
        </TooltipPopup>
      </Tooltip>
      {nested}
    </li>
  );
}
