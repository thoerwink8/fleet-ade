import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { Trash2Icon, Undo2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { useThreadTrashCommands } from "../../hooks/useThreadTrashCommands";
import { formatBytes } from "../../lib/formatBytes";
import {
  environmentsKeepingDeletedThreads,
  groupRecentlyDeleted,
  purgeConfirmCopy,
  purgeCountdownText,
  trashFailureText,
  type RecentlyDeletedRow,
} from "../../lib/recentlyDeleted.logic";
import { readLocalApi } from "../../localApi";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useServerConfigs } from "../../state/entities";
import { RelativeTime } from "../RelativeTime";
import { Spinner } from "../ui/spinner";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

const TRASH_PERMISSION_INPUT = { type: "thread.restore" } as const;
const PURGE_PERMISSION_INPUT = { type: "thread.purge" } as const;

function describeFailure(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error.code as Parameters<typeof trashFailureText>[0])
      : undefined;
  return trashFailureText(code) ?? (error instanceof Error ? error.message : "发生错误。");
}

function EnvironmentRecentlyDeleted(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly isFirst: boolean;
}) {
  const { environmentId } = props;
  const result = useAtomValue(
    orchestrationEnvironment.recentlyDeleted({ environmentId, input: {} }),
  );
  const canRestore = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      environmentId,
      TRASH_PERMISSION_INPUT,
    ),
  );
  const canPurge = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      environmentId,
      PURGE_PERMISSION_INPUT,
    ),
  );
  const { restoreDeletedThread, purgeDeletedThread } = useThreadTrashCommands();
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());

  const loaded = AsyncResult.isSuccess(result) ? result.value : null;
  const rows: RecentlyDeletedRow[] = (loaded?.items ?? [])
    .filter(
      (item) =>
        props.projectKeys === null || props.projectKeys.has(`${environmentId}:${item.projectId}`),
    )
    .map((item) => ({ ...item, environmentId }));
  const groups = groupRecentlyDeleted(rows);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({ type: "error", title, description: describeFailure(error) }),
    );
  };

  const runOn = async (
    row: RecentlyDeletedRow,
    action: (target: {
      environmentId: EnvironmentId;
      threadId: RecentlyDeletedRow["threadId"];
    }) => ReturnType<typeof restoreDeletedThread>,
    failureTitle: string,
  ) => {
    const key = row.threadId;
    if (pendingRef.current.has(key)) return;
    pendingRef.current.add(key);
    setPending(new Set(pendingRef.current));
    const outcome = await action({ environmentId, threadId: row.threadId }).finally(() => {
      pendingRef.current.delete(key);
      setPending(new Set(pendingRef.current));
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      reportFailure(failureTitle, squashAtomCommandFailure(outcome));
    }
  };

  const purge = async (targets: ReadonlyArray<RecentlyDeletedRow>) => {
    const api = readLocalApi();
    if (!api || targets.length === 0) return;
    const copy = purgeConfirmCopy(targets);
    const confirmed = await api.dialogs.confirm(copy.message, copy.options).catch(() => false);
    if (!confirmed) return;
    for (const row of targets) await runOn(row, purgeDeletedThread, "无法永久删除会话");
  };

  if (loaded === null || (rows.length === 0 && result.waiting)) {
    if (AsyncResult.isFailure(result) && !result.waiting) {
      return (
        <SettingsSection
          id={props.isFirst ? searchableSetting("recently-deleted").id : undefined}
          title={props.environmentLabel ?? searchableSetting("recently-deleted").title}
        >
          <SettingsRow
            title="无法加载最近删除"
            description={describeFailure(squashAtomCommandFailure(result))}
          />
        </SettingsSection>
      );
    }
    return (
      <SettingsSection
        id={props.isFirst ? searchableSetting("recently-deleted").id : undefined}
        title={props.environmentLabel ?? searchableSetting("recently-deleted").title}
      >
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              正在加载最近删除
            </span>
          }
        />
      </SettingsSection>
    );
  }

  if (groups.length === 0) {
    return (
      <SettingsSection
        id={props.isFirst ? searchableSetting("recently-deleted").id : undefined}
        title={props.environmentLabel ?? searchableSetting("recently-deleted").title}
      >
        <SettingsRow
          title="没有最近删除的会话"
          description="删除的会话会在这里保留 7 天，期间可以恢复。"
        />
      </SettingsSection>
    );
  }

  const totals = props.projectKeys === null ? loaded.totals : undefined;
  const sizeNote =
    totals !== undefined
      ? [
          totals.attachmentBytes !== null ? `附件 ${formatBytes(totals.attachmentBytes)}` : null,
          totals.worktreeBytes !== null ? `工作树 ${formatBytes(totals.worktreeBytes)}` : null,
        ]
          .filter((part) => part !== null)
          .join("，")
      : "";

  return (
    <>
      <SettingsSection
        id={props.isFirst ? searchableSetting("recently-deleted").id : undefined}
        title={props.environmentLabel ?? searchableSetting("recently-deleted").title}
      >
        <SettingsRow
          title={`${rows.length} 个会话在最近删除里`}
          description={[
            "保留 7 天，期间可以恢复；到期后自动永久删除。",
            sizeNote ? `占用空间：${sizeNote}。` : null,
          ]
            .filter((part) => part !== null)
            .join("")}
        />
      </SettingsSection>
      {groups.map((group) => (
        <SettingsSection
          key={group.key}
          title={
            props.environmentLabel
              ? `${group.projectTitle}（${props.environmentLabel}）`
              : group.projectTitle
          }
          headerAction={
            <Button
              type="button"
              variant="danger-secondary"
              size="sm"
              disabled={!canPurge}
              onClick={() => void purge(group.rows)}
            >
              {`全部永久删除（${group.rows.length}）`}
            </Button>
          }
        >
          {group.rows.map((row) => (
            <SettingsRow
              key={row.threadId}
              title={row.title}
              description={
                <span className="block truncate">
                  {row.archived ? "已归档 · " : null}
                  删除于 <RelativeTime timestamp={DateTime.formatIso(row.deletedAt)} />
                  {" · "}
                  {purgeCountdownText(row.purgeAt, loaded.now)}
                  {row.sideChatCount > 0 ? ` · 含 ${row.sideChatCount} 个侧聊` : null}
                </span>
              }
              control={
                <div className="flex shrink-0 items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          icon
                          aria-label={`恢复 ${row.title}`}
                          disabled={!canRestore || pending.has(row.threadId)}
                          onClick={() => void runOn(row, restoreDeletedThread, "无法恢复会话")}
                        />
                      }
                    >
                      <Undo2Icon className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup>恢复</TooltipPopup>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="danger-secondary"
                          size="sm"
                          icon
                          aria-label={`永久删除 ${row.title}`}
                          disabled={!canPurge || pending.has(row.threadId)}
                          onClick={() => void purge([row])}
                        />
                      }
                    >
                      <Trash2Icon className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup>永久删除</TooltipPopup>
                  </Tooltip>
                </div>
              }
            />
          ))}
        </SettingsSection>
      ))}
    </>
  );
}

export function RecentlyDeletedPanel() {
  const { scope, environments } = useSettingsScope();
  const configs = useServerConfigs();
  const environmentIds = environmentsKeepingDeletedThreads(scope.environmentIds, configs);
  if (environmentIds.length === 0) return null;

  const projectKeys =
    scope.kind === "project" || scope.kind === "checkout"
      ? new Set(scope.members.map((member) => `${member.environmentId}:${member.id}`))
      : null;
  return (
    <>
      {environmentIds.map((environmentId, index) => {
        const environment = environments.find((entry) => entry.environmentId === environmentId);
        const labels = environment
          ? settingsScopeEnvironmentLabels(environment, environments)
          : null;
        return (
          <EnvironmentRecentlyDeleted
            key={environmentId}
            environmentId={environmentId}
            environmentLabel={environmentIds.length > 1 && labels ? labels.primary : null}
            projectKeys={projectKeys}
            isFirst={index === 0}
          />
        );
      })}
    </>
  );
}
