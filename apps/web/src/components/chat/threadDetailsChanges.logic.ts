import type {
  PullRequestState,
  ReviewDiffFileStat,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";

/** Files listed before the rest fold into one "再显示 N 个" row. */
export const CHANGED_FILES_VISIBLE = 8;
/** Most rows drawn once expanded; a longer list is read in the diff panel. */
export const CHANGED_FILES_MAX = 100;

export interface ChangedFileRow {
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  /** Another changed file has this name, so the row also says which folder it is in. */
  readonly ambiguous: boolean;
  readonly additions: number;
  readonly deletions: number;
}

export interface ChangedFilesModel {
  readonly rows: ReadonlyArray<ChangedFileRow>;
  /** Files behind the "再显示 N 个" row while folded. */
  readonly hiddenCount: number;
  /** Files past the cap while expanded, which only the diff panel lists. */
  readonly overflowCount: number;
  readonly additions: number;
  readonly deletions: number;
}

/** The last two folders, so two files with one name read apart where there is no hover. */
export function shortDirectory(directory: string): string {
  const parts = directory.split("/").filter((part) => part !== "");
  return parts.length <= 2 ? parts.join("/") : "…/" + parts.slice(-2).join("/");
}

function splitPath(path: string): { name: string; directory: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { name: path, directory: "" }
    : { name: path.slice(slash + 1), directory: shortDirectory(path.slice(0, slash)) };
}

/** Files in the order the diff lists them; `expanded` shows every one, else the first few. */
export function presentChangedFiles(
  files: ReadonlyArray<ReviewDiffFileStat>,
  expanded: boolean,
): ChangedFilesModel {
  const split = files.map((file) => ({ file, ...splitPath(file.path) }));
  const nameCounts = new Map<string, number>();
  for (const entry of split) nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  const all: ChangedFileRow[] = split.map(({ file, name, directory }) => ({
    path: file.path,
    name,
    directory,
    ambiguous: (nameCounts.get(name) ?? 0) > 1,
    additions: file.additions,
    deletions: file.deletions,
  }));
  const shown = all.slice(0, expanded ? CHANGED_FILES_MAX : CHANGED_FILES_VISIBLE);
  return {
    rows: shown,
    hiddenCount: expanded ? 0 : all.length - shown.length,
    overflowCount: expanded ? all.length - shown.length : 0,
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
  /** What the session grant says: still reading, failed (offline, session error), or the answer. */
  readonly access: {
    readonly canReadFiles: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
  };
  readonly files: ReadonlyArray<ReviewDiffFileStat> | null;
  /** The Git status read or the diff preview read failed. */
  readonly failed: boolean;
}): ChangedFilesState {
  if (!input.isRepo) return { kind: "unavailable" };
  if (input.access.error !== null) return { kind: "error" };
  if (input.access.isPending) return { kind: "loading" };
  if (!input.access.canReadFiles) return { kind: "noAccess" };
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
  /** Null when this client has no shell for the child, as with a computer it is not connected to. */
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | null;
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
 * The pull requests the commander child sessions opened: one row each, in child order. A pull
 * request linked from two children shows once, under the first.
 */
export function buildChildPullRequestRows(
  children: ReadonlyArray<ChildSessionPullRequests>,
): ChildPullRequestRow[] {
  const seen = new Set<string>();
  const rows: ChildPullRequestRow[] = [];
  for (const child of children) {
    for (const link of visibleThreadPullRequests(child.pullRequests ?? [])) {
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

export type ChildPullRequestsSummary =
  | {
      readonly kind: "rows";
      readonly rows: ReadonlyArray<ChildPullRequestRow>;
      readonly unsynced: number;
    }
  | { readonly kind: "none" }
  | { readonly kind: "unsynced"; readonly unsynced: number };

/**
 * What the sub-list says. A child with no shell here (another computer this client is not
 * connected to) may have a pull request nobody here can see, so it counts as 未同步, never as
 * having none.
 */
export function summarizeChildPullRequests(
  children: ReadonlyArray<ChildSessionPullRequests>,
): ChildPullRequestsSummary {
  const rows = buildChildPullRequestRows(children);
  const unsynced = children.filter((child) => child.pullRequests === null).length;
  if (rows.length > 0) return { kind: "rows", rows, unsynced };
  return unsynced > 0 ? { kind: "unsynced", unsynced } : { kind: "none" };
}
