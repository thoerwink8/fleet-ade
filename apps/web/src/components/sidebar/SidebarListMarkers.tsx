import { ChevronRightIcon } from "lucide-react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="pointer-events-none relative mx-0.5 h-0"
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker:
    | "attention-header"
    | "working-header"
    | "snoozed-header"
    | "settled-header"
    | "disconnected-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle?: { expanded: boolean; onToggle: () => void } | undefined;
}) {
  const shelf =
    props.marker === "working-header"
      ? "working"
      : props.marker === "snoozed-header"
        ? "snoozed"
        : props.marker === "attention-header"
          ? "attention"
          : props.marker === "disconnected-header"
            ? "disconnected"
            : "settled";
  const dragState = props.isDropTarget ? "drop-target" : props.dragging ? "dragging" : undefined;
  const count = <span className="fa-count fa-count--quiet">{props.count}</span>;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative h-8", props.className)}
    >
      {props.toggle ? (
        <button
          type="button"
          data-sidebar-row={`shelf:${shelf}`}
          onClick={props.toggle.onToggle}
          aria-expanded={props.toggle.expanded}
          data-drag-state={dragState}
          data-testid={`sidebar-${shelf}-shelf-toggle`}
          className="fa-ghead fa-ghead--btn fa-touch fa-touch--y"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150",
              props.toggle.expanded && "rotate-90",
            )}
          />
          <span className="min-w-0 truncate">{props.label}</span>
          {count}
        </button>
      ) : (
        <div data-sidebar-row={`shelf:${shelf}`} className="fa-ghead">
          <span className="min-w-0 truncate">{props.label}</span>
          {count}
        </div>
      )}
    </SortableSidebarMarker>
  );
}

/** Names the computer the rows below it belong to, inside the disconnected column. */
export function SidebarDisconnectedEnvironmentHeader(props: {
  marker: `disconnected-env:${string}`;
  label: string;
  machine: EnvironmentMachineKind;
  count: number;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid="sidebar-disconnected-env-header"
      className="relative"
    >
      <div
        data-sidebar-environment={props.marker}
        className="flex h-7 items-center gap-1.5 px-2.5 text-xs text-sidebar-muted-foreground"
      >
        <EnvironmentMachineIcon kind={props.machine} className="size-3 shrink-0" />
        <span className="min-w-0 truncate">{props.label}</span>
        <span className="fa-count fa-count--quiet">{props.count}</span>
      </div>
    </SortableSidebarMarker>
  );
}
