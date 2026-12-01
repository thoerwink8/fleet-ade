import { CommandId } from "@t3tools/contracts";

import type { EnvironmentThreadShell, ThreadHeldAction } from "./models.ts";

export type HeldActionResolution = "approve" | "decline";

/**
 * What `permissionAtom` needs to know about the answer: the guard keys on the command type alone,
 * so the same input answers whether this session may approve before any held action is picked.
 */
export const HELD_ACTION_PERMISSION_INPUT = { type: "bot.held-action.resolve" } as const;

/**
 * The answer to one held action. The id names the record and the answer, so a double click or a
 * resend after a dropped reply is the same command and the server answers it from its receipt.
 */
export function heldActionResolveCommand(
  held: Pick<ThreadHeldAction, "id" | "threadId">,
  resolution: HeldActionResolution,
) {
  return {
    type: "bot.held-action.resolve" as const,
    commandId: CommandId.make(`web:bot-held-action:${held.id}:${resolution}`),
    threadId: held.threadId,
    heldActionId: held.id,
    resolution,
  };
}

const NO_HELD_ACTIONS: ReadonlyArray<ThreadHeldAction> = [];

/** The held actions waiting on a maintainer for this thread's bot, oldest first. */
export function pendingHeldActions(
  shell: Pick<EnvironmentThreadShell, "heldActions"> | null | undefined,
): ReadonlyArray<ThreadHeldAction> {
  return shell?.heldActions ?? NO_HELD_ACTIONS;
}
