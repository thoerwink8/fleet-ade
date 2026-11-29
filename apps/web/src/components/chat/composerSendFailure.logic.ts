export interface ComposerBannerActionFailure {
  readonly title: string;
  readonly description: string;
  readonly detail?: string;
}

export type ComposerBannerActionFailureState = Readonly<
  Record<string, ComposerBannerActionFailure>
>;

/** Records failures under their originating thread so shared banner ids cannot leak stale copy. */
export function recordComposerBannerActionFailure(
  state: ComposerBannerActionFailureState,
  threadKey: string,
  id: string,
  failure: ComposerBannerActionFailure,
): ComposerBannerActionFailureState {
  return { ...state, [`${threadKey}:${id}`]: failure };
}

export function dismissComposerBannerActionFailure(
  state: ComposerBannerActionFailureState,
  threadKey: string,
  id: string,
): ComposerBannerActionFailureState {
  const scopedId = `${threadKey}:${id}`;
  if (!(scopedId in state)) return state;
  const next = { ...state };
  delete next[scopedId];
  return next;
}

/** Rekeys failures by original banner id, exposing only entries from the active thread. */
export function visibleComposerBannerActionFailures(
  state: ComposerBannerActionFailureState,
  threadKey: string,
): ComposerBannerActionFailureState {
  const prefix = `${threadKey}:`;
  return Object.fromEntries(
    Object.entries(state).flatMap(([scopedId, failure]) =>
      scopedId.startsWith(prefix) ? [[scopedId.slice(prefix.length), failure] as const] : [],
    ),
  );
}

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
  readonly variant?: "error" | "warning" | "info";
  readonly actions: ReadonlyArray<ComposerSendFailureAction>;
  /** Fanout/recovery entries survive ordinary failures: each model keeps its own retry action. */
  readonly pinned?: boolean;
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
 * Ordinary send failures replace earlier ordinary ones. Fanout and recovery failures are pinned
 * entries that survive them, so one paste or send failure cannot erase another model's retry
 * actions.
 */
export function upsertComposerSendFailure(
  state: ComposerSendFailureState,
  failure: ComposerSendFailure,
  preserveTargetFailures = false,
): ComposerSendFailureState {
  const current = state[failure.targetKey] ?? [];
  const retained = preserveTargetFailures
    ? current
    : current.filter((entry) => entry.pinned === true);
  const withoutSameId = retained.filter((entry) => entry.id !== failure.id);
  const next = preserveTargetFailures ? { ...failure, pinned: true as const } : failure;
  return { ...state, [failure.targetKey]: [...withoutSameId, next] };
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
