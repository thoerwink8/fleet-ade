/** Why a queued run has not started, as the thread status line says it. */
export interface QueuedStatusInput {
  readonly latestRunStatus: string | null | undefined;
  readonly runtime:
    | {
        readonly status: string;
        readonly awaitingSlot?: boolean | undefined;
      }
    | null
    | undefined;
}

export const QUEUED_BEHIND_TURN_LABEL = "结束后再发";
export const QUEUED_FOR_SLOT_LABEL = "等空位";

/**
 * A queued run waits for a free concurrency slot ("等空位"), or for the turn already running in the
 * same thread to end ("结束后再发"). Only the first is a slot wait; ui-terms.md keeps the two apart.
 */
export function queuedStatusLineLabel(input: QueuedStatusInput): string | null {
  const { runtime } = input;
  const waitsForSlot =
    runtime?.status === "queued" ||
    (runtime?.status === "starting" && runtime.awaitingSlot === true);
  if (waitsForSlot) return QUEUED_FOR_SLOT_LABEL;
  if (input.latestRunStatus !== "queued") return null;
  const turnInProgress =
    runtime?.status === "preparing" ||
    runtime?.status === "starting" ||
    runtime?.status === "running" ||
    runtime?.status === "waiting";
  return turnInProgress ? QUEUED_BEHIND_TURN_LABEL : QUEUED_FOR_SLOT_LABEL;
}
