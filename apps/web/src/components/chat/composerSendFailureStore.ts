import { create } from "zustand";

import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import {
  clearComposerSendFailure,
  composerSendFailureTargetKey,
  upsertComposerSendFailure,
  visibleComposerSendFailure,
  type ComposerSendFailure,
  type ComposerSendFailureState,
} from "./composerSendFailure.logic";

let nextFailureSequence = 0;

export function nextComposerSendFailureId(): string {
  nextFailureSequence += 1;
  return `send-failure-${nextFailureSequence}`;
}

export const useComposerSendFailureStore = create<ComposerSendFailureState>(() => ({}));

/** Reports a failure for a composer, replacing any earlier one on that target. */
export function reportComposerSendFailure(
  target: ComposerThreadTarget,
  failure: Omit<ComposerSendFailure, "id" | "targetKey"> & { readonly id?: string },
): ComposerSendFailure {
  const targetKey = composerSendFailureTargetKey(target);
  const record: ComposerSendFailure = {
    id: failure.id ?? nextComposerSendFailureId(),
    targetKey,
    title: failure.title,
    ...(failure.description !== undefined ? { description: failure.description } : {}),
    actions: failure.actions,
  };
  useComposerSendFailureStore.setState((state) => upsertComposerSendFailure(state, record), true);
  return record;
}

/** Clears the failure shown on a composer (retry succeeded, dismissed, or target deleted). */
export function dismissComposerSendFailure(target: ComposerThreadTarget, id?: string): void {
  const targetKey = composerSendFailureTargetKey(target);
  useComposerSendFailureStore.setState(
    (state) => clearComposerSendFailure(state, targetKey, id),
    true,
  );
}

/** The failure to show for the currently open composer, if any. */
export function useComposerSendFailure(
  target: ComposerThreadTarget,
): ComposerSendFailure | undefined {
  const targetKey = composerSendFailureTargetKey(target);
  return useComposerSendFailureStore((state) => visibleComposerSendFailure(state, targetKey));
}

// A deleted draft's failure must not linger. Draft keys are bare ids (no thread scope),
// so prune any whose draft session is gone whenever the draft store changes.
useComposerDraftStore.subscribe((draftState) => {
  const failures = useComposerSendFailureStore.getState();
  const next = Object.fromEntries(
    Object.entries(failures).filter(([targetKey]) => {
      if (targetKey.includes(":")) return true; // thread-scoped, not a draft
      return draftState.getDraftSession(targetKey as never) !== null;
    }),
  );
  if (Object.keys(next).length !== Object.keys(failures).length) {
    useComposerSendFailureStore.setState(next, true);
  }
});
