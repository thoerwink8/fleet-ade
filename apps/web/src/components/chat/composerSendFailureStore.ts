import { create } from "zustand";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import {
  clearComposerSendFailure,
  composerSendFailureTargetKey,
  upsertComposerSendFailure,
  visibleComposerSendFailures,
  type ComposerSendFailure,
  type ComposerSendFailureState,
} from "./composerSendFailure.logic";

let nextFailureSequence = 0;

export function nextComposerSendFailureId(): string {
  nextFailureSequence += 1;
  return `send-failure-${nextFailureSequence}`;
}

export const useComposerSendFailureStore = create<ComposerSendFailureState>(() => ({}));

/** Reports a failure for a composer; independent fanout entries can retain their siblings. */
export function reportComposerSendFailure(
  target: ComposerThreadTarget,
  failure: Omit<ComposerSendFailure, "id" | "targetKey"> & {
    readonly id?: string;
    readonly preserveTargetFailures?: boolean;
  },
): ComposerSendFailure {
  const targetKey = composerSendFailureTargetKey(target);
  const record: ComposerSendFailure = {
    id: failure.id ?? nextComposerSendFailureId(),
    targetKey,
    title: failure.title,
    ...(failure.description !== undefined ? { description: failure.description } : {}),
    actions: failure.actions,
    ...(failure.variant !== undefined ? { variant: failure.variant } : {}),
  };
  useComposerSendFailureStore.setState(
    (state) => upsertComposerSendFailure(state, record, failure.preserveTargetFailures),
    true,
  );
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

/** The failures to show for the currently open composer. */
export function useComposerSendFailures(
  target: ComposerThreadTarget,
): ReadonlyArray<ComposerSendFailure> {
  const targetKey = composerSendFailureTargetKey(target);
  return useComposerSendFailureStore((state) => visibleComposerSendFailures(state, targetKey));
}
