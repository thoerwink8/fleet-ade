import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";

import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";

export function refreshRecentlyDeleted(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(orchestrationEnvironment.recentlyDeleted({ environmentId, input: {} }));
}

type TrashTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Brings a deleted thread back, or deletes it for good; both go through the guarded dispatch. */
export function useThreadTrashCommands() {
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const run = async (type: "thread.restore" | "thread.purge", target: TrashTarget) => {
    const result = await dispatch({
      environmentId: target.environmentId,
      input: { type, commandId: CommandId.make(randomUUID()), threadId: target.threadId },
    });
    // A refusal can mean the list is stale, so the list is read again whatever the outcome.
    refreshRecentlyDeleted(target.environmentId);
    if (result._tag === "Success") {
      // Whichever way the thread left the list, the Undo that would restore it no longer applies.
      ThreadUndo.invalidate(
        "delete",
        scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId)),
      );
      if (type === "thread.restore") refreshArchivedThreadsForEnvironment(target.environmentId);
    }
    return result;
  };
  return {
    restoreDeletedThread: (target: TrashTarget) => run("thread.restore", target),
    purgeDeletedThread: (target: TrashTarget) => run("thread.purge", target),
  };
}
