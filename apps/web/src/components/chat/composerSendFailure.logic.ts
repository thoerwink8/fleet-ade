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

export type ComposerSendFailureState = Readonly<Record<string, ReadonlyArray<ComposerSendFailure>>>;

export function composerSendFailureTargetKey(target: ComposerThreadTarget): string {
  return composerTargetKey(target);
}

const NO_FAILURES: ReadonlyArray<ComposerSendFailure> = [];

/** Failures show only while their composer is open; navigating away just hides them. */
export function visibleComposerSendFailures(
  state: ComposerSendFailureState,
  targetKey: string,
): ReadonlyArray<ComposerSendFailure> {
  return state[targetKey] ?? NO_FAILURES;
}

/**
 * Ordinary send failures replace earlier ones. Fanout and recovery failures opt into retaining
 * sibling entries so one model cannot erase another model's retry actions.
 */
export function upsertComposerSendFailure(
  state: ComposerSendFailureState,
  failure: ComposerSendFailure,
  preserveTargetFailures = false,
): ComposerSendFailureState {
  const current = preserveTargetFailures ? (state[failure.targetKey] ?? []) : [];
  const withoutSameId = current.filter((entry) => entry.id !== failure.id);
  return { ...state, [failure.targetKey]: [...withoutSameId, failure] };
}

/** Removes one failure, or the whole target for dismissal and deletion. */
export function clearComposerSendFailure(
  state: ComposerSendFailureState,
  targetKey: string,
  id?: string,
): ComposerSendFailureState {
  const current = state[targetKey];
  if (!current) return state;
  if (id === undefined) {
    const next = { ...state };
    delete next[targetKey];
    return next;
  }
  const remaining = current.filter((entry) => entry.id !== id);
  if (remaining.length === current.length) return state;
  if (remaining.length > 0) return { ...state, [targetKey]: remaining };
  const next = { ...state };
  delete next[targetKey];
  return next;
}
