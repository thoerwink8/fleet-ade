import { useAtomValue } from "@effect/atom-react";
import { fleetSummaryRowKey } from "@t3tools/client-runtime/state/fleet-summary";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FleetSummaryRow } from "@t3tools/contracts";
import { useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useFleetCoordinator } from "~/state/fleetCoordinator";
import { fleetTaskControl } from "~/state/fleetTaskControl";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  type FleetTaskControlEntry,
  fleetRowAttempt,
  fleetTaskControlEntry,
} from "./FleetBoard.logic";

export type FleetTaskControlKind = "stop" | "redispatch";

/**
 * Stop and redispatch for the board's rows. Commands go to the coordinator,
 * which may differ from the machine the board reads from. Each click leaves one
 * entry per row; an entry is replaced when the call settles, so none stays pending.
 */
export function useFleetTaskControl(
  sourceEnvironmentId: EnvironmentId | null,
  connectedIds: ReadonlySet<string>,
) {
  const coordinator = useFleetCoordinator(sourceEnvironmentId);
  const coordinatorId =
    coordinator.status === "live" && coordinator.state?.coordinatorId
      ? (coordinator.state.coordinatorId as EnvironmentId)
      : null;
  const canOperate = useAtomValue(fleetTaskControl.stop.permissionAtom(coordinatorId));
  const stop = useAtomCommand(fleetTaskControl.stop, {
    reportFailure: false,
    reportDefect: false,
  });
  const redispatch = useAtomCommand(fleetTaskControl.redispatch, {
    reportFailure: false,
    reportDefect: false,
  });
  const [entries, setEntries] = useState<ReadonlyMap<string, FleetTaskControlEntry>>(new Map());

  const coordinatorConnected = coordinatorId !== null && connectedIds.has(coordinatorId);
  const shared = { coordinatorConnected, canOperate: canOperate === true };

  const settle = (key: string, entry: FleetTaskControlEntry | undefined) =>
    setEntries((current) => {
      const next = new Map(current);
      if (entry === undefined) next.delete(key);
      else next.set(key, entry);
      return next;
    });

  const run = useStableCallback(async (kind: FleetTaskControlKind, row: FleetSummaryRow) => {
    const key = fleetSummaryRowKey(row);
    const attempt = fleetRowAttempt(row);
    if (
      coordinatorId === null ||
      row.repo === undefined ||
      row.issue === undefined ||
      row.taskId === undefined ||
      attempt === undefined ||
      entries.get(key)?.phase === "pending"
    )
      return;
    settle(key, { phase: "pending", kind, attempt });
    const input = {
      repo: row.repo,
      issue: row.issue,
      taskId: row.taskId,
      expectedAttempt: attempt,
    };
    try {
      const result = await (kind === "stop" ? stop : redispatch)({
        environmentId: coordinatorId,
        input,
      });
      if (result._tag === "Success") {
        settle(key, fleetTaskControlEntry(kind, attempt, Date.now(), result.value));
      } else if (isAtomCommandInterrupted(result)) {
        settle(key, undefined);
      } else {
        const error = squashAtomCommandFailure(result);
        settle(
          key,
          fleetTaskControlEntry(kind, attempt, Date.now(), {
            failure: error instanceof Error ? error.message : "请重试",
          }),
        );
      }
    } catch {
      settle(key, fleetTaskControlEntry(kind, attempt, Date.now(), { failure: "请重试" }));
    }
  });

  return { shared, entries, run };
}
