import {
  type CommandId,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canRestoreDraftAfterUndo,
  classifyRewindUndoOutcome,
  formatRewindUndoFailure,
  planRewoundNotice,
  rewindUndoFailureMessage,
  REWIND_UNSUPPORTED_NOTICE,
} from "./rewindUndo.logic";

/** The thread-undo kind a rewind's notice is filed under; a sent message invalidates it. */
export const REWIND_UNDO_KIND = "rewind";

const UNDO_WAIT_TIMEOUT_MS = 60_000;

/** The composer draft around a rewind: what it held before, and what the rewind put there. */
interface RewindDraftSnapshot {
  readonly target: ComposerThreadTarget;
  readonly promptBefore: string;
  readonly promptAfter: string;
  readonly addedImageIds: ReadonlyArray<string>;
  readonly addedFileIds: ReadonlyArray<string>;
}

function readThread(threadRef: ScopedThreadRef): OrchestrationV2AppThread | null {
  const projection = Option.getOrNull(
    appAtomRegistry.get(environmentThreadDetails.stateAtom(threadRef)).data,
  );
  return projection?.thread ?? null;
}

/** Waits until the thread reports the undo of `requestId` as done or failed. */
function waitForRewindUndoOutcome(
  threadRef: ScopedThreadRef,
  requestId: CommandId,
  timeoutMs = UNDO_WAIT_TIMEOUT_MS,
) {
  const threadAtom = environmentThreadDetails.stateAtom(threadRef);
  return new Promise<ReturnType<typeof classifyRewindUndoOutcome>>((resolve) => {
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const finish = (outcome: ReturnType<typeof classifyRewindUndoOutcome>) => {
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      unsubscribe();
      resolve(outcome);
    };
    const inspect = () => {
      const thread = readThread(threadRef);
      if (thread === null) return;
      const outcome = classifyRewindUndoOutcome(thread, requestId);
      if (outcome.kind !== "pending") finish(outcome);
    };
    unsubscribe = appAtomRegistry.subscribe(threadAtom, inspect);
    timeout = globalThis.setTimeout(
      () => finish({ kind: "failed", code: "rewind-undo-failed" }),
      timeoutMs,
    );
    inspect();
  });
}

/** Puts the earlier draft back, unless the person has typed in the composer since the rewind. */
function restoreDraftAfterUndo(draft: RewindDraftSnapshot): boolean {
  const store = useComposerDraftStore.getState();
  const currentPrompt = store.getComposerDraft(draft.target)?.prompt ?? "";
  if (!canRestoreDraftAfterUndo({ currentPrompt, promptAfterRewind: draft.promptAfter })) {
    return false;
  }
  store.setPrompt(draft.target, draft.promptBefore);
  for (const id of draft.addedImageIds) store.removeImage(draft.target, id);
  for (const id of draft.addedFileIds) store.removeFile(draft.target, id);
  return true;
}

/**
 * After a rewind finished: offer to undo it (button, or the thread-undo shortcut) while the
 * server still keeps the undo, or say in one sentence why it cannot be undone.
 */
export function showRewoundNotice(input: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly requestId: CommandId;
  /** The server advertises `threadRewindUndo`. */
  readonly supportsUndo: boolean;
  readonly draft: RewindDraftSnapshot;
  readonly undoRollback: (value: {
    environmentId: EnvironmentId;
    input: { threadId: ThreadId; requestId: CommandId };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  /** Called with the earlier prompt after the draft was put back. */
  readonly onDraftRestored?: (prompt: string) => void;
}): void {
  const plan = planRewoundNotice({
    supportsUndo: input.supportsUndo,
    thread: readThread(input.threadRef),
    requestId: input.requestId,
  });
  if (plan.kind === "none") return;
  if (plan.kind === "unsupported") {
    toastManager.add(stackedThreadToast({ type: "info", title: REWIND_UNSUPPORTED_NOTICE }));
    return;
  }
  const claim = ThreadUndo.begin(REWIND_UNDO_KIND, scopedThreadKey(input.threadRef));
  showThreadUndoNotice({
    action: "Rewound",
    claim,
    failureTitle: "无法撤销回退",
    undoneToast: {
      title: "已撤销回退",
      ...(plan.doneNote === null ? {} : { description: plan.doneNote }),
    },
    undo: async () => {
      const failure = (message: string): AtomCommandResult<unknown, unknown> =>
        AsyncResult.failure(Cause.fail(new Error(message)));
      const result = await input.undoRollback({
        environmentId: input.environmentId,
        input: { threadId: input.threadId, requestId: input.requestId },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return result;
        return failure(formatRewindUndoFailure(squashAtomCommandFailure(result)));
      }
      const outcome = await waitForRewindUndoOutcome(input.threadRef, input.requestId);
      if (outcome.kind === "failed") {
        return failure(rewindUndoFailureMessage(outcome.code));
      }
      if (restoreDraftAfterUndo(input.draft)) input.onDraftRestored?.(input.draft.promptBefore);
      return result;
    },
  });
}
