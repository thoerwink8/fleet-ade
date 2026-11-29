import type {
  PullRequestState,
  ReviewDiffFileStat,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";

/** Files listed before the rest fold into one "再显示 N 个" row. */
export const CHANGED_FILES_VISIBLE = 8;

export interface ChangedFileRow {
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ChangedFilesModel {
  readonly rows: ReadonlyArray<ChangedFileRow>;
  readonly hiddenCount: number;
  readonly additions: number;
  readonly deletions: number;
}

function splitPath(path: string): { name: string; directory: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { name: path, directory: "" }
    : { name: path.slice(slash + 1), directory: path.slice(0, slash) };
}

/** Files in the order the diff lists them; `expanded` shows every one, else the first few. */
export function presentChangedFiles(
  files: ReadonlyArray<ReviewDiffFileStat>,
  expanded: boolean,
): ChangedFilesModel {
  const all: ChangedFileRow[] = files.map((file) => ({
    path: file.path,
    ...splitPath(file.path),
    additions: file.additions,
    deletions: file.deletions,
  }));
  const shown = expanded ? all : all.slice(0, CHANGED_FILES_VISIBLE);
  return {
    rows: shown,
    hiddenCount: all.length - shown.length,
    additions: all.reduce((sum, row) => sum + row.additions, 0),
    deletions: all.reduce((sum, row) => sum + row.deletions, 0),
  };
}

export type ChangedFilesState =
  | { readonly kind: "unavailable" }
  | { readonly kind: "noAccess" }
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "empty" }
  | { readonly kind: "files"; readonly files: ReadonlyArray<ReviewDiffFileStat> };

/** Which of the zone's file-list states applies. A failed read with files already in hand keeps them. */
export function resolveChangedFilesState(input: {
  readonly isRepo: boolean;
  readonly canReadFiles: boolean;
  readonly files: ReadonlyArray<ReviewDiffFileStat> | null;
  readonly failed: boolean;
}): ChangedFilesState {
  if (!input.isRepo) return { kind: "unavailable" };
  if (!input.canReadFiles) return { kind: "noAccess" };
  if (input.files !== null) {
    return input.files.length === 0 ? { kind: "empty" } : { kind: "files", files: input.files };
  }
  return input.failed ? { kind: "error" } : { kind: "loading" };
}

/** Same fields as the version-control row's query, so both read one cached preview. */
export function buildChangesRevision(input: {
  readonly workspaceMutationId: string | null;
  readonly refName: string | null;
  readonly workingTree: { readonly insertions: number; readonly deletions: number };
  readonly branchChanges?:
    | {
        readonly baseRef: string | null;
        readonly insertions: number;
        readonly deletions: number;
      }
    | null
    | undefined;
}): string {
  return JSON.stringify([
    input.workspaceMutationId,
    input.refName,
    input.workingTree.insertions,
    input.workingTree.deletions,
    input.branchChanges?.baseRef,
    input.branchChanges?.insertions,
    input.branchChanges?.deletions,
  ]);
}

export interface ChildSessionPullRequests {
  readonly threadId: string;
  readonly title: string | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
}

export interface ChildPullRequestRow {
  readonly key: string;
  readonly number: number;
  /** The pull request title; null while the host has not been read yet. */
  readonly title: string | null;
  readonly state: PullRequestState | null;
  readonly isDraft: boolean;
  readonly url: string;
  readonly childThreadId: string;
  readonly childTitle: string | null;
}

/**
 * The pull requests the commander's child sessions opened: one row each, in child order. A pull
 * request linked from two children shows once, under the first.
 */
export function buildChildPullRequestRows(
  children: ReadonlyArray<ChildSessionPullRequests>,
): ChildPullRequestRow[] {
  const seen = new Set<string>();
  const rows: ChildPullRequestRow[] = [];
  for (const child of children) {
    for (const link of visibleThreadPullRequests(child.pullRequests)) {
      const key = `${link.host}/${link.repository}#${link.number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        key,
        number: link.number,
        title: link.snapshot?.title ?? null,
        state: link.snapshot?.state ?? null,
        isDraft: link.snapshot?.isDraft ?? false,
        url: link.url,
        childThreadId: child.threadId,
        childTitle: child.title,
      });
    }
  }
  return rows;
}

export interface ChildSessionSource {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string | null;
  /** Null when this source does not carry pull requests (the child list query). */
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | null;
}

/**
 * One child can come from two places: the child list the server answers (it also knows children
 * on another computer) and the live thread shells (current pull requests). One row per child:
 * the shell's pull requests win because they update as the child works, the title falls back to
 * whichever source has one, and order follows the server's list first.
 */
export function mergeChildSessions(
  listed: ReadonlyArray<ChildSessionSource>,
  live: ReadonlyArray<ChildSessionSource>,
): ChildSessionPullRequests[] {
  const keyOf = (child: ChildSessionSource) => `${child.environmentId}/${child.threadId}`;
  const liveByKey = new Map(live.map((child) => [keyOf(child), child]));
  const order = [
    ...listed,
    ...live.filter((child) => !listed.some((l) => keyOf(l) === keyOf(child))),
  ];
  const seen = new Set<string>();
  const merged: ChildSessionPullRequests[] = [];
  for (const child of order) {
    const key = keyOf(child);
    if (seen.has(key)) continue;
    seen.add(key);
    const shell = liveByKey.get(key);
    merged.push({
      threadId: child.threadId,
      title: child.title ?? shell?.title ?? null,
      pullRequests: shell?.pullRequests ?? child.pullRequests ?? [],
    });
  }
  return merged;
}
