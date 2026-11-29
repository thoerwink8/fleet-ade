import type {
  ChildSummaryListItem,
  EnvironmentId,
  ScopedThreadRef,
  RepositoryIdentity,
  ThreadId,
} from "@t3tools/contracts";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { projectChangeRequestUrl } from "@t3tools/client-runtime/change-request-links";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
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
  presentChangedFiles,
  resolveChangedFilesState,
  summarizeChildPullRequests,
  type ChildPullRequestRow,
  type ChildSessionRow,
} from "./threadDetailsChanges.logic";
import {
  ThreadDetailsZone,
  ThreadDetailsZoneNote,
  ThreadDetailsZoneRow,
  ThreadDetailsZoneSubhead,
} from "./ThreadDetailsZone";

function ChildPullRequestRowView({
  row,
  url,
  threadRef,
}: {
  row: ChildPullRequestRow;
  /** The host's page for the pull request; null when the project's repository is not known. */
  url: string | null;
  threadRef: ScopedThreadRef;
}) {
  const openPrLink = useOpenPrLink(threadRef);
  const state =
    row.state === null ? null : resolvePullRequestState({ state: row.state, isDraft: false });
  const label = `#${row.number}${row.childTitle === null ? "" : ` ${row.childTitle}`}`;
  return (
    <ThreadDetailsZoneRow
      icon={
        row.state === null ? (
          <PullRequestGlyph.pullRequest />
        ) : (
          <ChangeRequestStatusIcon state={row.state} isDraft={false} />
        )
      }
      label={label}
      value={state === null ? "状态未知" : state.label}
      tooltip={row.childTitle === null ? undefined : `${row.childTitle} 开的 PR`}
      ariaLabel={`PR ${label}`}
      onClick={url === null ? undefined : (event) => openPrLink(event, url)}
    />
  );
}

/** The pull requests the live child rows carry, from the server's own record of each child. */
function ChildPullRequests({
  environmentId,
  listed,
  threadRef,
  repositoryIdentity,
}: {
  environmentId: EnvironmentId;
  listed: ReadonlyArray<ChildSummaryListItem>;
  threadRef: ScopedThreadRef;
  repositoryIdentity: RepositoryIdentity | null;
}) {
  const summary = summarizeChildPullRequests(
    listed.map((child): ChildSessionRow => ({
      threadId: child.threadId,
      title: child.title ?? null,
      pr: child.pr ?? null,
      crossMachine: child.environmentId !== undefined && child.environmentId !== environmentId,
    })),
  );
  const repository = sourceControlClients.repositorySelector(repositoryIdentity);
  return (
    <>
      <ThreadDetailsZoneSubhead>子会话开的 PR</ThreadDetailsZoneSubhead>
      {summary.kind === "none" ? (
        <ThreadDetailsZoneNote>子会话没开 PR</ThreadDetailsZoneNote>
      ) : null}
      {summary.kind === "crossMachine" ? (
        <ThreadDetailsZoneNote>另一台电脑上的 PR 这里看不到</ThreadDetailsZoneNote>
      ) : null}
      {summary.kind === "rows" ? (
        <>
          <div role="list" aria-label="子会话开的 PR" data-child-pull-requests>
            {summary.rows.map((row) => (
              <div role="listitem" key={row.key}>
                <ChildPullRequestRowView
                  row={row}
                  url={
                    repository === null
                      ? null
                      : projectChangeRequestUrl(repositoryIdentity, repository, row.number)
                  }
                  threadRef={threadRef}
                />
              </div>
            ))}
          </div>
          {summary.crossMachine > 0 ? (
            <ThreadDetailsZoneNote>另一台电脑上的 PR 这里看不到</ThreadDetailsZoneNote>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * 更改: the files this session changed with their lines, and in a commander session the pull
 * requests its child sessions opened. A file opens the existing diff panel; pull requests open
 * the way every other pull request link does. `children` carries the rows that act on the
 * changes (Git actions), which stay where they were.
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
  /** The project's repository, to build a pull request's page address. */
  repositoryIdentity: RepositoryIdentity | null;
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
  const access = useFilesystemReadAccess(props.environmentId);
  const revision = gitStatus
    ? buildChangesRevision({
        workspaceMutationId: props.workspaceMutationId,
        refName: gitStatus.refName,
        workingTree: gitStatus.workingTree,
        branchChanges: gitStatus.branchChanges,
      })
    : null;
  const preview = useEnvironmentQuery(
    readsChanges && access.canReadFiles && revision !== null && props.gitCwd !== null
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
    isRepo: readsChanges && gitStatus?.isRepo !== false,
    access,
    files,
    failed:
      (preview.error !== null && preview.error !== undefined) ||
      (gitStatusQuery.error !== null && gitStatusQuery.error !== undefined),
  });

  const childrenQuery = useEnvironmentQuery(
    props.isDraft
      ? null
      : orchestrationEnvironment.v2.commandChildrenLive({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        }),
  );
  // Pushed by the server. null is "no first frame yet" and an empty list is "no children".
  const listedChildren = childrenQuery.data ?? [];
  const childrenFailed = childrenQuery.error !== null && childrenQuery.error !== undefined;
  const isCommander = listedChildren.length > 0;

  if (filesState.kind === "unavailable" && !isCommander && !childrenFailed && !props.hasExtras)
    return null;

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
          <div
            role="list"
            aria-label="改动的文件"
            data-changed-files
            {...(expanded ? { "data-expanded": "" } : {})}
          >
            {model.rows.map((row) => (
              <div role="listitem" key={row.path}>
                <ThreadDetailsZoneRow
                  icon={<FileDiffIcon />}
                  label={
                    <span className="ade-details-file">
                      <span className="ade-details-file__name">{row.name}</span>
                      {row.ambiguous ? (
                        <span className="ade-details-file__dir">
                          {row.directory === "" ? "项目根目录" : row.directory}
                        </span>
                      ) : null}
                    </span>
                  }
                  value={
                    <>
                      <span className="add">+{formatDiffCount(row.additions)}</span>
                      <span className="del">-{formatDiffCount(row.deletions)}</span>
                    </>
                  }
                  tooltip={row.path}
                  className={row.ambiguous ? "ade-details-row--two" : undefined}
                  ariaLabel={`${row.path}，增 ${row.additions} 行，删 ${row.deletions} 行`}
                  disabled={props.onOpenChanges === undefined}
                  onClick={
                    props.onOpenChanges === undefined ? () => undefined : props.onOpenChanges
                  }
                />
              </div>
            ))}
          </div>
          {model.overflowCount > 0 ? (
            <ThreadDetailsZoneNote>
              还有 {model.overflowCount} 个文件，在差异面板里看
            </ThreadDetailsZoneNote>
          ) : null}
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
        <ChildPullRequests
          environmentId={props.environmentId}
          listed={listedChildren}
          threadRef={threadRef}
          repositoryIdentity={props.repositoryIdentity}
        />
      ) : null}
      {childrenFailed && !isCommander ? (
        <ThreadDetailsZoneNote tone="error">无法读取子会话</ThreadDetailsZoneNote>
      ) : null}
      {props.children}
    </ThreadDetailsZone>
  );
}
