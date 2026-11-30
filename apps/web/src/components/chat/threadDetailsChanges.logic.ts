import type { PullRequestState, ReviewDiffFileStat } from "@t3tools/contracts";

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

/** A child session as the server's live list names it. */
export interface ChildSessionRow {
  readonly threadId: string;
  readonly title: string | null;
  /** The pull request on the row; absent when the child opened none or runs on another computer. */
  readonly pr: {
    readonly number: number;
    readonly state: string;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly isDraft?: boolean | undefined;
  } | null;
  /** The child runs on another computer, whose pull requests this server cannot see. */
  readonly crossMachine: boolean;
}

export interface ChildPullRequestRow {
  readonly key: string;
  readonly number: number;
  /** null while the host has not been read ("unknown" on the row). */
  readonly state: PullRequestState | null;
  /** false while the host has not been read, so an unsnapshotted draft does not pass as open. */
  readonly isDraft: boolean;
  /** The pull request's own page on its host; null on rows from older servers, which get no link. */
  readonly url: string | null;
  /** The pull request's title; null before the host has been read. */
  readonly title: string | null;
  readonly childThreadId: string;
  readonly childTitle: string | null;
}

function pullRequestStateOf(text: string): PullRequestState | null {
  return text === "open" || text === "closed" || text === "merged" ? text : null;
}

export type ChildPullRequestsSummary =
  | {
      readonly kind: "rows";
      readonly rows: ReadonlyArray<ChildPullRequestRow>;
      readonly crossMachine: number;
    }
  | { readonly kind: "none" }
  | { readonly kind: "crossMachine"; readonly count: number };

/**
 * What the sub-list says, from the rows the server pushes. A child on another computer with no
 * pull request on its row may still have one that this server cannot see, so it never counts as
 * having none; it also never syncs, so it is not called 未同步 either. One pull request linked
 * from two children shows once, under the first.
 */
export function summarizeChildPullRequests(
  children: ReadonlyArray<ChildSessionRow>,
): ChildPullRequestsSummary {
  const seen = new Set<number>();
  const rows: ChildPullRequestRow[] = [];
  let crossMachine = 0;
  for (const child of children) {
    if (child.pr !== null) {
      if (seen.has(child.pr.number)) continue;
      seen.add(child.pr.number);
      rows.push({
        key: `#${child.pr.number}`,
        number: child.pr.number,
        state: pullRequestStateOf(child.pr.state),
        isDraft: child.pr.isDraft ?? false,
        url: child.pr.url ?? null,
        title: child.pr.title ?? null,
        childThreadId: child.threadId,
        childTitle: child.title,
      });
    } else if (child.crossMachine) {
      crossMachine += 1;
    }
  }
  if (rows.length > 0) return { kind: "rows", rows, crossMachine };
  return crossMachine > 0 ? { kind: "crossMachine", count: crossMachine } : { kind: "none" };
}
