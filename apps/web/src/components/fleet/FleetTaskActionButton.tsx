import type { EnvironmentId, FleetSummaryRow, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";

import { Button } from "../ui/button";
import type { FleetTaskAction } from "./FleetBoard.logic";
import type { FleetTaskControlKind } from "./useFleetTaskControl";

/**
 * One action of `fleetTaskActions`. Stop and redispatch run the command; the two
 * session actions link to the thread. A disabled action keeps its reason on the
 * button, and a missing connection or permission swaps in the way to fix it.
 */
export function FleetTaskActionButton({
  action,
  row,
  size,
  onControl,
}: {
  action: FleetTaskAction;
  row: FleetSummaryRow;
  size: "xs" | "sm";
  onControl: (kind: FleetTaskControlKind, row: FleetSummaryRow) => void;
}) {
  if (action.replacement !== undefined) {
    return (
      <Button
        variant="secondary"
        size={size}
        title={action.disabledReason}
        render={<Link to="/settings/connections" />}
      >
        {action.replacement}
      </Button>
    );
  }
  if (action.kind === "open-session" || action.kind === "handle") {
    if (!action.enabled || action.threadId === undefined) {
      return (
        <Button variant="secondary" size={size} disabled title={action.disabledReason}>
          {action.label}
        </Button>
      );
    }
    return (
      <Button
        variant={action.kind === "handle" ? "warning-outline" : "secondary"}
        size={size}
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{
              environmentId: row.environmentId as EnvironmentId,
              threadId: action.threadId as ThreadId,
            }}
          />
        }
      >
        {action.label}
        {action.kind === "open-session" ? <ArrowUpRightIcon aria-hidden /> : null}
      </Button>
    );
  }
  return (
    <Button
      variant={action.kind === "stop" ? "danger-secondary" : "secondary"}
      size={size}
      disabled={!action.enabled}
      title={action.disabledReason}
      onClick={() => onControl(action.kind === "stop" ? "stop" : "redispatch", row)}
    >
      {action.label}
    </Button>
  );
}
