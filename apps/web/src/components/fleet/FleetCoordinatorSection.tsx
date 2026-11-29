import { useAtomCommand } from "~/state/use-atom-command";
import { useFleetCoordinator, fleetCoordinator } from "~/state/fleetCoordinator";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { Link } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";

/**
 * The board's coordinator strip: who holds the coordinator, the entry to its
 * session, and the two term moves. Handover is offered from the coordinator's
 * own machine; takeover is offered everywhere else, and force needs one
 * confirmation. Term numbers stay off the page.
 */
export function FleetCoordinatorSection({
  sourceEnvironmentId,
  candidates,
  machineName,
}: {
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly candidates: readonly EnvironmentId[];
  readonly machineName: (environmentId: EnvironmentId) => string;
}) {
  const view = useFleetCoordinator(sourceEnvironmentId);
  const handover = useAtomCommand(fleetCoordinator.handover, "fleet coordinator handover");
  const takeover = useAtomCommand(fleetCoordinator.takeover, "fleet coordinator takeover");
  const [forceOpen, setForceOpen] = useState(false);

  if (sourceEnvironmentId === null || view.status !== "live" || view.state === null) return null;

  const coordinatorId = view.state.coordinatorId;
  const sessionThreadId = view.state.sessionThreadId;
  const thisMachineIsCoordinator = coordinatorId === sourceEnvironmentId;
  const targets = candidates.filter((candidate) => candidate !== sourceEnvironmentId);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-5 py-2 text-xs text-muted-foreground">
      <span className="min-w-0">
        协调者：
        {coordinatorId === null
          ? "暂无"
          : thisMachineIsCoordinator
            ? "这台电脑"
            : machineName(coordinatorId as EnvironmentId)}
      </span>
      {sessionThreadId !== null && coordinatorId !== null ? (
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: coordinatorId as EnvironmentId,
            threadId: sessionThreadId as ThreadId,
          }}
          className="text-foreground underline-offset-2 hover:underline"
        >
          协调者会话
        </Link>
      ) : null}
      {thisMachineIsCoordinator && targets.length > 0 ? (
        <Menu>
          <MenuTrigger render={<Button variant="secondary" size="sm" />}>交出协调者</MenuTrigger>
          <MenuPopup align="start">
            {targets.map((target) => (
              <MenuItem
                key={target}
                onClick={() => handover({ environmentId: sourceEnvironmentId, input: { target } })}
              >
                {machineName(target)}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
      {!thisMachineIsCoordinator ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            void takeover({ environmentId: sourceEnvironmentId, input: { force: false } }).then(
              (result) => {
                if (result._tag === "Success" && result.value.outcome === "needs-confirmation")
                  setForceOpen(true);
              },
            )
          }
        >
          设为协调者
        </Button>
      ) : null}
      <AlertDialog open={forceOpen} onOpenChange={setForceOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>强制接任协调者？</AlertDialogTitle>
            <AlertDialogDescription>
              现任协调者的电脑现在联系不上。强制接任会把协调者交给这台电脑，现任电脑恢复在线后会让出。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="secondary" />}>取消</AlertDialogClose>
            <Button
              onClick={() => {
                setForceOpen(false);
                void takeover({ environmentId: sourceEnvironmentId, input: { force: true } });
              }}
            >
              强制接任
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
