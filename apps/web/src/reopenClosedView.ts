import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import type { ClosedPanelTab, ClosedViewEntry } from "./closedViewStore";
import type { PullRequestListPreferences } from "./components/pullRequest/pullRequestListPreferences";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

export interface ReopenOwnerState {
  environmentKnown: boolean;
  catalogReady: boolean;
  ownerExists: boolean;
  /** False only for a side chat tab whose thread is gone from the shell. */
  sideChatExists: boolean;
  shellLive: boolean;
  panel: ThreadRightPanelState;
}

export function planNextReopen(
  entries: readonly ClosedViewEntry[],
  ownerState: (entry: ClosedViewEntry) => ReopenOwnerState,
): { drop: ClosedViewEntry[]; restore: ClosedViewEntry | null } {
  const drop: ClosedViewEntry[] = [];
  for (const entry of entries) {
    const owner = ownerState(entry);
    if (!owner.environmentKnown) {
      if (!owner.catalogReady) break;
      drop.push(entry);
      continue;
    }
    // An archived thread is not in the live shell, so only the reopen itself can tell
    // whether it still exists; see reopenClosedThread.
    if (entry.kind === "thread") return { drop, restore: entry };
    if (!owner.ownerExists || !owner.sideChatExists) {
      if (owner.shellLive) continue;
      break;
    }
    const alreadyOpen =
      owner.panel.isOpen && owner.panel.surfaces.some((s) => s.id === entry.surface.id);
    if (alreadyOpen) {
      drop.push(entry);
      continue;
    }
    return { drop, restore: entry };
  }
  return { drop, restore: null };
}

type PullRequestsSearchLike = Partial<PullRequestListPreferences> & {
  repository?: string;
  number?: number;
  selectedProjectId?: ProjectId;
  selectedHost?: string;
  selectedEnvironmentId?: EnvironmentId;
};

export function pullRequestsSearchForRestore<S extends PullRequestsSearchLike>(
  previous: S,
  selected: RightPanelSurface | null,
): S & PullRequestListPreferences {
  const {
    repository: _repository,
    number: _number,
    selectedProjectId: _projectId,
    selectedHost: _host,
    selectedEnvironmentId: _environmentId,
    ...filters
  } = previous;
  return {
    ...filters,
    involvement: previous.involvement ?? "all",
    state: previous.state ?? "open",
    ...(selected?.kind === "pull-request"
      ? {
          repository: selected.repository,
          number: selected.number,
          selectedProjectId: selected.projectId as ProjectId,
          ...(selected.host === undefined ? {} : { selectedHost: selected.host }),
          ...(selected.environmentId === undefined
            ? {}
            : { selectedEnvironmentId: selected.environmentId as EnvironmentId }),
        }
      : {}),
  } as S & PullRequestListPreferences;
}

export type ReopenThreadOutcome =
  /** Back on the thread: unarchived, or it was already active. */
  | "reopened"
  /** The computer is not connected right now; the entry stays for a retry. */
  | "offline"
  /** The server could not do it this time (timeout, network, internal error); the entry stays. */
  | "unavailable"
  /** The server confirmed the thread does not exist or was deleted; the entry is useless. */
  | "gone";

export interface ReopenThreadDeps {
  /** True only once the computer's thread list has loaded and is live. */
  isEnvironmentLive: () => boolean;
  /** The live shell entry; archived threads are absent from it once the list is live. */
  readShell: () => { archivedAt: string | null; deletedAt: string | null } | null;
  /** Unarchives on the server. "gone" only when the server says the thread is missing or deleted. */
  unarchive: () => Promise<"reopened" | "gone" | "unavailable">;
  navigate: () => Promise<void>;
}

/** Unarchives the thread the user closed and navigates back to it. Never creates a thread. */
export async function reopenClosedThread(deps: ReopenThreadDeps): Promise<ReopenThreadOutcome> {
  // A null shell means "archived or gone" only while the list is live; before that it means
  // "not loaded yet", so wait as if offline instead of unarchiving blind.
  if (!deps.isEnvironmentLive()) return "offline";
  const shell = deps.readShell();
  if (shell !== null && shell.deletedAt !== null) return "gone";
  if (shell === null || shell.archivedAt !== null) {
    const result = await deps.unarchive();
    if (result !== "reopened") return result;
  }
  await deps.navigate();
  return "reopened";
}

export async function reopenClosedView(
  view: ClosedPanelTab,
  options: {
    workspaceAvailable: boolean;
  },
): Promise<boolean> {
  const panels = useRightPanelStore.getState();
  const ref = view.threadRef;

  const surface = view.surface;
  if (
    !options.workspaceAvailable &&
    (surface.kind === "files" || (surface.kind === "file" && !surface.attachment))
  )
    return false;
  switch (surface.kind) {
    case "file":
      if (surface.attachment) panels.openAttachment(ref, surface.attachment);
      else {
        panels.openFile(ref, surface.relativePath, surface.revealLine ?? undefined);
        if (typeof surface.folderTrail === "string") {
          panels.navigateFolder(ref, surface.id, surface.relativePath, surface.folderTrail);
        }
      }
      break;
    case "files": {
      const rootAlreadyExists = selectThreadRightPanelState(
        panels.byThreadKey,
        rightPanelHostRef(ref),
      ).surfaces.some((current) => current.kind === "files");
      panels.open(ref, "files");
      if (!rootAlreadyExists && typeof surface.folderTrail === "string") {
        panels.navigateFolder(ref, surface.id, "", surface.folderTrail);
      }
      break;
    }
    case "pull-request":
      panels.openPullRequest(ref, surface);
      break;
    case "side-chat":
      panels.openSideChat(ref, surface.threadId);
      break;
    default:
      panels.open(ref, surface.kind);
  }
  return true;
}
