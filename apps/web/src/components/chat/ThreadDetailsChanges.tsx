import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { FileDiffIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  selectThreadBranchBaseRef,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "~/diffPanelStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useQuietThreadShells } from "~/state/entities";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { revisionedQuery } from "~/state/revisionedQuery";
import { vcsEnvironment } from "~/state/vcs";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ChangeRequestStatusIcon } from "../ThreadStatusIndicators";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import {
  buildChangesRevision,
  buildChildPullRequestRows,
  mergeChildSessions,
  presentChangedFiles,
  resolveChangedFilesState,
  type ChildPullRequestRow,
} from "./threadDetailsChanges.logic";
import {
  ThreadDetailsZone,
  ThreadDetailsZoneNote,
  ThreadDetailsZoneRow,
  ThreadDetailsZoneSubhead,
} from "./ThreadDetailsZone";

function ChildPullRequestRowView({
  row,
  threadRef,
}: {
  row: ChildPullRequestRow;
  threadRef: ScopedThreadRef;
}) {
  const openPrLink = useOpenPrLink(threadRef);
  const state =
    row.state === null ? null : resolvePullRequestState({ state: row.state, isDraft: row.isDraft });
  const label = `#${row.number}${row.title === null ? "" : ` ${row.title}`}`;
  return (
    <ThreadDetailsZoneRow
      icon={
        row.state === null ? (
          <PullRequestGlyph.pullRequest />
        ) : (
          <ChangeRequestStatusIcon state={row.state} isDraft={row.isDraft} />
        )
      }
      label={label}
      value={state === null ? "未同步" : state.label}
      tooltip={row.childTitle === null ? undefined : `${row.childTitle} 开的 PR`}
      ariaLabel={`PR ${label}`}
      onClick={(event) => openPrLink(event, row.url)}
    />
  );
}

/**
 * 更改: the files this session changed with their lines, and in a commander session the pull
 * requests its child sessions opened. A file opens the existing diff panel; pull requests open
 * the way every other pull request link does. `children` carries the rows that act on the
 * changes (this session's own pull request, Git actions), which stay where they were.
 */
export function ThreadDetailsChanges(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  gitCwd: string | null;
  /** A draft has no session on the server yet, so nothing to list and no child sessions. */
  isDraft: boolean;
  /** The folder is a Git repository this session may read changes from. */
  showFiles: boolean;
  workspaceMutationId: string | null;
  onOpenChanges?: (() => void) | undefined;
  /** True when `children` will render a row, so a session without file changes still shows. */
  hasExtras: boolean;
  children?: ReactNode;
}) {
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const [expanded, setExpanded] = useState(false);
  const readsChanges = props.showFiles && props.gitCwd !== null;

  const gitStatusQuery = useEnvironmentQuery(
    readsChanges && props.gitCwd !== null
      ? vcsEnvironment.status({ environmentId: props.environmentId, input: { cwd: props.gitCwd } })
      : null,
  );
  const gitStatus = gitStatusQuery.data;
  const changesBaseRef = useDiffPanelStore((state) => selectThreadBranchBaseRef(state, threadRef));
  const ignoreWhitespaceSetting = useClientSettings((settings) => settings.diffIgnoreWhitespace);
  const ignoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? ignoreWhitespaceSetting;
  const { canReadFiles } = useFilesystemReadAccess(props.environmentId);
  const revision = gitStatus
    ? buildChangesRevision({
        workspaceMutationId: props.workspaceMutationId,
        refName: gitStatus.refName,
        workingTree: gitStatus.workingTree,
        branchChanges: gitStatus.branchChanges,
      })
    : null;
  const preview = useEnvironmentQuery(
    readsChanges && canReadFiles && revision !== null && props.gitCwd !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: props.environmentId,
            input: {
              cwd: props.gitCwd,
              ...(changesBaseRef ? { baseRef: changesBaseRef } : {}),
              ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          revision,
        )
      : null,
  );
  const files =
    preview.data?.sources.find((source) => source.kind === "branch-range")?.files ?? null;
  const filesState = resolveChangedFilesState({
    isRepo: readsChanges,
    canReadFiles,
    files,
    failed: preview.error !== null && preview.error !== undefined,
  });

  const childrenQuery = useEnvironmentQuery(
    props.isDraft
      ? null
      : orchestrationEnvironment.commandChildren({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        }),
  );
  const childItems = childrenQuery.data?.children ?? [];
  // Which sessions are children comes from the server list (it also names children on another
  // computer). Their pull requests come from the live shells, so one a child opens shows without
  // a reload. A child present in both becomes one row.
  const shells = useQuietThreadShells();
  const listedChildren = childItems.map((child) => ({
    environmentId: child.environmentId ?? props.environmentId,
    threadId: child.threadId,
    title: child.title ?? null,
    pullRequests: null,
  }));
  const mergedChildren = mergeChildSessions(
    listedChildren,
    shells
      .filter((shell) =>
        listedChildren.some(
          (child) => child.threadId === shell.id && child.environmentId === shell.environmentId,
        ),
      )
      .map((shell) => ({
        environmentId: shell.environmentId,
        threadId: shell.id,
        title: shell.title,
        pullRequests: shell.pullRequests ?? [],
      })),
  );
  const childRows = buildChildPullRequestRows(mergedChildren);
  const isCommander = mergedChildren.length > 0;

  if (filesState.kind === "unavailable" && !isCommander && !props.hasExtras) return null;

  const model =
    filesState.kind === "files" ? presentChangedFiles(filesState.files, expanded) : null;

  return (
    <ThreadDetailsZone
      id="changes"
      title="更改"
      titleAside={
        model === null ? undefined : (
          <span>
            <span className="text-diff-addition-foreground">
              +{formatDiffCount(model.additions)}
            </span>{" "}
            <span className="text-diff-deletion-foreground">
              -{formatDiffCount(model.deletions)}
            </span>
          </span>
        )
      }
    >
      {filesState.kind === "noAccess" ? (
        <ThreadDetailsZoneNote>没有读取文件的权限</ThreadDetailsZoneNote>
      ) : null}
      {filesState.kind === "error" ? (
        <ThreadDetailsZoneNote tone="error">无法读取更改</ThreadDetailsZoneNote>
      ) : null}
      {filesState.kind === "loading" ? (
        <ThreadDetailsZoneNote>正在读取更改</ThreadDetailsZoneNote>
      ) : null}
      {filesState.kind === "empty" ? (
        <ThreadDetailsZoneNote>这个会话还没有改文件</ThreadDetailsZoneNote>
      ) : null}
      {model !== null ? (
        <>
          <div role="list" aria-label="改动的文件" data-changed-files>
            {model.rows.map((row) => (
              <div role="listitem" key={row.path}>
                <ThreadDetailsZoneRow
                  icon={<FileDiffIcon />}
                  label={
                    <>
                      {row.name}
                      {row.directory === "" ? null : <span className="dir">{row.directory}</span>}
                    </>
                  }
                  value={
                    <>
                      <span className="add">+{formatDiffCount(row.additions)}</span>
                      <span className="del">-{formatDiffCount(row.deletions)}</span>
                    </>
                  }
                  tooltip={row.path}
                  ariaLabel={`${row.path}，增 ${row.additions} 行，删 ${row.deletions} 行`}
                  disabled={props.onOpenChanges === undefined}
                  onClick={
                    props.onOpenChanges === undefined ? () => undefined : props.onOpenChanges
                  }
                />
              </div>
            ))}
          </div>
          {model.hiddenCount > 0 || expanded ? (
            <button
              type="button"
              className="ade-details-note ade-touch-target"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded ? "收起" : `再显示 ${model.hiddenCount} 个`}
            </button>
          ) : null}
        </>
      ) : null}

      {isCommander ? (
        <>
          <ThreadDetailsZoneSubhead>子会话开的 PR</ThreadDetailsZoneSubhead>
          {childRows.length === 0 ? (
            <ThreadDetailsZoneNote>子会话还没有开 PR</ThreadDetailsZoneNote>
          ) : (
            <div role="list" aria-label="子会话开的 PR" data-child-pull-requests>
              {childRows.map((row) => (
                <div role="listitem" key={row.key}>
                  <ChildPullRequestRowView row={row} threadRef={threadRef} />
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
      {props.children}
    </ThreadDetailsZone>
  );
}
