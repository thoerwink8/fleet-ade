import { createElement, Fragment } from "react";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ErrorDetailsDisclosure } from "./ErrorDetailsDisclosure";

export interface ComposerBannerActionFailure {
  readonly title: string;
  readonly description: string;
  readonly detail?: string;
}

export function withComposerBannerActionFailure(
  item: ComposerBannerStackItem,
  failure: ComposerBannerActionFailure | undefined,
  onDismiss: () => void,
): ComposerBannerStackItem {
  if (!failure) return item;
  return {
    ...item,
    variant: "error",
    title: failure.title,
    description: failure.description,
    dismissLabel: "关闭操作错误",
    onDismiss,
    children:
      failure.detail === undefined
        ? null
        : createElement(
            Fragment,
            null,
            item.children,
            createElement(ErrorDetailsDisclosure, { detail: failure.detail }),
          ),
  };
}

/** Namespaces failures by thread so a shared banner id cannot leak stale copy across threads. */
export function scopedComposerBannerActionFailureId(threadKey: string, id: string): string {
  return `${threadKey}:${id}`;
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
