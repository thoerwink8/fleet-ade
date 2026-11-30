import { useAtomValue } from "@effect/atom-react";
import type { ChildSummaryListItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import { deriveCompletedBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveModelDisplayName } from "@t3tools/client-runtime/model-display";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { deriveThreadPendingBackgroundTasks } from "../ChatView.logic";
import { useProjects, useQuietThreadShells, useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import {
  backgroundWorkRowsFromChildren,
  backgroundWorkRowsFromCommands,
  backgroundWorkRowsFromSubagents,
  backgroundWorkCounts,
  backgroundWorkRepoLabel,
  applyChildSummaries,
} from "./threadDetailsTasks.logic";

/**
 * Reads a child summary row into the shape the section model wants. A local child's summary row
 * carries no `title`, so the row is named by its thread's own title.
 */
function childSessionOf(item: ChildSummaryListItem, threadTitle: string | null) {
  return {
    threadId: item.threadId,
    title: item.title ?? threadTitle,
    phase: item.phase,
    activity: item.activity,
    needsYou: item.needsYou,
    reason: item.reason,
    conclusion: item.conclusion,
    createdAtMs: item.createdAtMs,
    updatedAt: item.updatedAt,
    ...(item.repo === undefined ? {} : { repo: item.repo }),
    ...(item.environmentLabel === undefined ? {} : { environmentLabel: item.environmentLabel }),
    grandchildCount: item.grandchildCount,
    ...(item.agent === undefined ? {} : { agent: item.agent }),
    ...(item.stale === true ? { stale: true } : {}),
    ...(item.environmentId === undefined ? {} : { environmentId: item.environmentId }),
    goalSummary: item.goalSummary,
    ...(item.branch === undefined ? {} : { branch: item.branch }),
    revision: item.revision,
  };
}

/**
 * Every 后台任务 row of one session, merged from the three live sources: the thread projection
 * (subagents and commands) and the pushed child-summary list. The section and the header count
 * both read this, so the two numbers come from one derivation and one subscription.
 */
export function useBackgroundWork(environmentId: EnvironmentId, threadId: ThreadId) {
  const threadProjection = useQuietThreadProjection(scopeThreadRef(environmentId, threadId));
  const projection = threadProjection?.projection ?? null;
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const providersByEnvironment = useEnvironmentProviders();
  const projects = useProjects();
  // Only project ids are read here, so the quiet list: it does not change on every streamed turn.
  const shells = useQuietThreadShells();

  // The same roster the composer banner reads, so the count here and there agree.
  const pendingTasks = deriveThreadPendingBackgroundTasks(projection);
  // Pushed by the server: the whole list once, then only the rows that change.
  const childrenQuery = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandChildrenLive({
      environmentId,
      input: { threadId },
    }),
  );
  // `null` is "no first frame yet", an empty list is "no children"; both show no counts.
  const children = childrenQuery.data ?? [];
  const childrenFailed = childrenQuery.error !== null && childrenQuery.error !== undefined;

  const sessionDriver =
    projection?.providerThreads.find(
      (entry) => entry.id === projection.thread.activeProviderThreadId,
    )?.driver ??
    projection?.providerThreads.at(-1)?.driver ??
    projection?.providerSessions.at(-1)?.driver ??
    null;
  const providers = providersByEnvironment.get(environmentId) ?? [];
  const instanceEntries = deriveProviderInstanceEntries(providers);
  const sessionInstanceEntry = instanceEntries.find(
    (entry) => entry.instanceId === projection?.thread.providerInstanceId,
  );
  const sessionAgentName =
    sessionInstanceEntry?.displayName ??
    (sessionDriver !== null ? (PROVIDER_DISPLAY_NAMES[sessionDriver] ?? sessionDriver) : null);

  const subagentRows = backgroundWorkRowsFromSubagents(projection?.subagents ?? [], {
    canOperateWorkflow,
    modelName: (subagent) =>
      resolveModelDisplayName({
        driverKind: subagent.driver,
        model: subagent.model,
        models: instanceEntries.find((entry) => entry.instanceId === subagent.providerInstanceId)
          ?.models,
      }),
  });
  const childSessions = children.map((item) =>
    childSessionOf(
      item,
      item.environmentId === undefined
        ? (shells.find(
            (entry) => entry.environmentId === environmentId && entry.id === item.threadId,
          )?.title ?? null)
        : null,
    ),
  );
  const folded = applyChildSummaries(subagentRows, childSessions);
  const finishedCommandTasks =
    projection === null
      ? []
      : deriveCompletedBackgroundWork({
          providerThreads: projection.providerThreads,
          activeProviderThreadId: projection.thread.activeProviderThreadId,
        });
  const commandRows = backgroundWorkRowsFromCommands(
    [...pendingTasks, ...finishedCommandTasks],
    sessionAgentName,
  );
  const childRows = backgroundWorkRowsFromChildren(childSessions, folded.used);
  // A local row names no repo of its own, so it takes its child thread's project, else this
  // session's, written as owner/name like the other computers' repos. A subagent that runs on
  // another computer keeps no repo until its summary arrives.
  const projectOf = (projectId: string | undefined) =>
    projects.find((entry) => entry.environmentId === environmentId && entry.id === projectId);
  const shellProjectId = (id: string | null) =>
    id === null
      ? undefined
      : shells.find((entry) => entry.environmentId === environmentId && entry.id === id)?.projectId;
  const sessionRepo = backgroundWorkRepoLabel(projectOf(shellProjectId(threadId)));
  const rows = [...folded.rows, ...commandRows, ...childRows].map((row) => {
    if (row.repo !== null || row.machine !== null) return row;
    if (row.source === "subagent" && row.childThreadId === null && row.summaryThreadId !== null) {
      return row;
    }
    return {
      ...row,
      repo: backgroundWorkRepoLabel(projectOf(shellProjectId(row.summaryThreadId))) ?? sessionRepo,
    };
  });

  return {
    /** Null until the session's projection has loaded. */
    projection,
    rows,
    childCount: children.length,
    childrenFailed,
    /** Running and waiting-on-you counts over every row, not only the filtered ones. */
    counts: backgroundWorkCounts(rows),
  };
}
