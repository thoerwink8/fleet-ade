import { composerTargetKey } from "../../composerDraftStore";
import type { ComposerThreadTarget } from "../../composerDraftStore";

/** One actionable send/recovery failure, pinned to the composer it belongs to. */
export interface ComposerSendFailureAction {
  readonly id: string;
  readonly label: string;
  readonly run: () => void;
}

export interface ComposerSendFailure {
  /** Unique per occurrence: a re-report of the same problem is a new failure. */
  readonly id: string;
  /** Scoped thread key or draft id, matching `composerTargetKey`. */
  readonly targetKey: string;
  readonly title: string;
  readonly description?: string;
  readonly actions: ReadonlyArray<ComposerSendFailureAction>;
}

export type ComposerSendFailureState = Readonly<Record<string, ComposerSendFailure>>;

export function composerSendFailureTargetKey(target: ComposerThreadTarget): string {
  return composerTargetKey(target);
}

/** A failure shows only while its own composer is open; navigating away just hides it. */
export function visibleComposerSendFailure(
  state: ComposerSendFailureState,
  targetKey: string,
): ComposerSendFailure | undefined {
  return state[targetKey];
}

/** Records a failure for its composer, replacing any earlier one on the same target. */
export function upsertComposerSendFailure(
  state: ComposerSendFailureState,
  failure: ComposerSendFailure,
): ComposerSendFailureState {
  return { ...state, [failure.targetKey]: failure };
}

/** Removes a specific failure. A newer failure on the same target is left untouched. */
export function clearComposerSendFailure(
  state: ComposerSendFailureState,
  targetKey: string,
  id?: string,
): ComposerSendFailureState {
  const current = state[targetKey];
  if (!current) return state;
  if (id !== undefined && current.id !== id) return state;
  const next = { ...state };
  delete next[targetKey];
  return next;
}
