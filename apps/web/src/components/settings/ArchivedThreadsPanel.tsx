import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { Spinner } from "~/components/ui/spinner";
import { ArchiveIcon, ArchiveX, Trash2Icon } from "lucide-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { useSettingsScope } from "./SettingsScopeContext";
import { useThreadActions } from "../../hooks/useThreadActions";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { applyThreadBatch } from "../Sidebar.logic";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSectionHeader,
} from "./settingsLayout";
import { SettingsGroup } from "./SettingsGroup";
import { searchableSetting } from "./settingsSearch";
import { ProjectFavicon } from "../ProjectFavicon";

import { useRef, useState } from "react";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";

const ARCHIVE_ACTIONS = [
  { action: "unarchive", label: "取消归档", Icon: ArchiveX },
  { action: "delete", label: "删除", Icon: Trash2Icon },
] as const;
type ArchiveAction = (typeof ARCHIVE_ACTIONS)[number]["action"];

export function ArchivedThreadsPanel() {
  const { scope, groups: projectGroups, environments } = useSettingsScope();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const batchThreads = useOrchestrationCommand(threadEnvironment.batch, { reportFailure: false });
  const pendingActionsRef = useRef(new Set<string>());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(scope.environmentIds);

  const { groups: archivedGroups, hasMultipleEnvironments } = (() => {
    const selectedProjectKeys =
      scope.kind === "project" || scope.kind === "checkout"
        ? new Set(scope.members.map((member) => `${member.environmentId}:${member.id}`))
        : null;
    const projectsByEnvironmentAndId = new Map(
      archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
        snapshot.projects
          .filter(
            (project) =>
              selectedProjectKeys === null ||
              selectedProjectKeys.has(`${environmentId}:${project.id}`),
          )
          .map(
            (project) => [`${environmentId}:${project.id}`, { ...project, environmentId }] as const,
          ),
      ),
    );
    const environmentLabels = new Map(
      environments.map((environment) => {
        const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
        return [environment.environmentId, secondary ? `${primary} (${secondary})` : primary];
      }),
    );
    const threads = archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => ({
        ...presentThreadShell(environmentId, thread),
        environmentLabel: environmentLabels.get(environmentId) ?? environmentId,
      })),
    );
    const hasMultipleEnvironments =
      new Set(
        threads
          .filter((thread) =>
            projectsByEnvironmentAndId.has(`${thread.environmentId}:${thread.projectId}`),
          )
          .map((thread) => thread.environmentId),
      ).size > 1;
    const logicalGroupsByProjectKey = new Map(
      projectGroups.flatMap((group) =>
        group.memberProjectRefs.map(
          (member) => [`${member.environmentId}:${member.projectId}`, group] as const,
        ),
      ),
    );

    const archivedProjects = Array.from(projectsByEnvironmentAndId.values());
    const groups = new Map<
      string,
      {
        readonly project: (typeof archivedProjects)[number];
        readonly title: string;
        readonly threads: Array<(typeof threads)[number]>;
      }
    >();
    for (const project of archivedProjects) {
      const projectThreads: Array<(typeof threads)[number]> = [];
      for (const thread of threads) {
        if (thread.projectId === project.id && thread.environmentId === project.environmentId) {
          projectThreads.push(thread);
        }
      }
      if (projectThreads.length > 0) {
        const physicalProjectKey = `${project.environmentId}:${project.id}` as const;
        const logicalGroup = hasMultipleEnvironments
          ? logicalGroupsByProjectKey.get(physicalProjectKey)
          : undefined;
        const groupKey = logicalGroup?.projectKey ?? physicalProjectKey;
        const group = groups.get(groupKey);
        if (group) {
          group.threads.push(...projectThreads);
        } else {
          groups.set(groupKey, {
            project,
            title: logicalGroup?.displayName ?? project.title,
            threads: projectThreads,
          });
        }
      }
    }
    const sortedGroups = Array.from(groups, ([key, group]) => ({
      ...group,
      key,
      threads: group.threads.toSorted((left, right) => {
        const leftKey = left.archivedAt ?? left.createdAt;
        const rightKey = right.archivedAt ?? right.createdAt;
        return rightKey.localeCompare(leftKey) || right.id.localeCompare(left.id);
      }),
    }));
    return { groups: sortedGroups, hasMultipleEnvironments };
  })();

  type ArchivedThread = (typeof archivedGroups)[number]["threads"][number];

  const reportFailure = (result: AtomCommandResult<unknown, unknown> | null, title: string) => {
    if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: error instanceof Error ? error.message : "发生错误。",
      }),
    );
  };

  const unarchiveGroup = async (threads: readonly ArchivedThread[]) => {
    const { prunedKeys, failures } = await applyThreadBatch({
      threads: threads.map((thread) => ({
        environmentId: thread.environmentId,
        id: thread.id,
        title: thread.title,
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      })),
      dispatch: (group) =>
        batchThreads({
          environmentId: group.environmentId,
          input: { operation: "unarchive", threadIds: group.threadIds },
        }),
    });
    if (prunedKeys.size > 0) refreshArchivedThreads();
    if (failures.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "有会话未能取消归档",
          description: failures.join("\n"),
        }),
      );
    }
  };
  const handleThreadAction = async (action: ArchiveAction, thread: ArchivedThread) => {
    const target = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(target);
    // Context menus can outlive their render, so checks and cleanup use the live set.
    const pending = pendingActionsRef.current;
    if (pending.has(key)) return;
    pending.add(key);
    setPendingKeys(new Set(pending));
    const result = await settlePromise(async () => {
      const result = await (action === "unarchive"
        ? unarchiveThread(target)
        : confirmAndDeleteThread(target, thread.title));
      if (result._tag === "Success") refreshArchivedThreads();
      return result;
    }).finally(() => {
      pending.delete(key);
      setPendingKeys(new Set(pending));
    });
    reportFailure(
      result._tag === "Failure" ? result : result.value,
      action === "unarchive" ? "无法取消归档" : "无法删除会话",
    );
  };

  const handleContextMenu = async (thread: ArchivedThread, position: { x: number; y: number }) => {
    const pending = pendingActionsRef.current;
    if (pending.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))) return;
    const result = await settlePromise(async () => {
      const clicked = await readLocalApi()?.contextMenu.show(
        ARCHIVE_ACTIONS.map(({ action, label }) => ({
          id: action,
          label,
          destructive: action === "delete",
        })),
        position,
      );
      if (clicked === "unarchive" || clicked === "delete")
        await handleThreadAction(clicked, thread);
    });
    reportFailure(result, "无法操作已归档会话");
  };

  return (
    <SettingsPageContainer>
      <SettingsSearchTarget
        id={searchableSetting("archive").id}
        className="-m-2 flex flex-col gap-3 p-2"
      >
        <SettingsSectionHeader title={searchableSetting("archive").title} />
        {archivedGroups.length === 0 ? (
          <SettingsGroup>
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  {isLoadingArchive ? (
                    <Spinner size="sm" tone="muted" />
                  ) : (
                    <ArchiveIcon className="size-3.5 text-muted-foreground" />
                  )}
                  {isLoadingArchive
                    ? "正在加载已归档会话"
                    : archiveError
                      ? "无法加载已归档会话"
                      : "没有已归档会话"}
                </span>
              }
              description={
                isLoadingArchive
                  ? "正在检查已连接的电脑。"
                  : (archiveError ?? "已归档会话将显示在这里。")
              }
            />
          </SettingsGroup>
        ) : (
          archivedGroups.map(({ key, project, title, threads: projectThreads }) => (
            <section key={key} className="space-y-1.5">
              <SettingsSectionHeader
                as="h3"
                title={title}
                icon={<ProjectFavicon project={project} />}
                headerAction={
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void unarchiveGroup(projectThreads)}
                  >
                    {`取消归档（${projectThreads.length}）`}
                  </Button>
                }
              />
              <SettingsGroup>
                {projectThreads.map((thread) => {
                  const threadKey = scopedThreadKey(
                    scopeThreadRef(thread.environmentId, thread.id),
                  );
                  return (
                    <SettingsRow
                      key={`${thread.environmentId}:${thread.id}`}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        void handleContextMenu(thread, { x: event.clientX, y: event.clientY });
                      }}
                      title={thread.title}
                      description={
                        <span className={hasMultipleEnvironments ? "block truncate" : undefined}>
                          {hasMultipleEnvironments ? `${thread.environmentLabel} · ` : null}
                          已归档 <RelativeTime timestamp={thread.archivedAt ?? thread.createdAt} />
                          {" · 创建于 "}
                          <RelativeTime timestamp={thread.createdAt} />
                        </span>
                      }
                      control={
                        <div className="flex shrink-0 items-center gap-2">
                          {ARCHIVE_ACTIONS.map(({ action, label, Icon }) => (
                            <Tooltip key={action}>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant={action === "delete" ? "danger-secondary" : "secondary"}
                                    size="sm"
                                    icon
                                    aria-label={`${label} ${thread.title}`}
                                    disabled={pendingKeys.has(threadKey)}
                                    onClick={() => void handleThreadAction(action, thread)}
                                  />
                                }
                              >
                                <Icon className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipPopup>{label}</TooltipPopup>
                            </Tooltip>
                          ))}
                        </div>
                      }
                    />
                  );
                })}
              </SettingsGroup>
            </section>
          ))
        )}
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}
