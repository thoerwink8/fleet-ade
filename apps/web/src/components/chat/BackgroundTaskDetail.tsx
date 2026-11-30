import {
  AuthOrchestrationOperateScope,
  type ChildSummaryDetail,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { newMessageId } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  useQuietThreadProjection,
  useThreadShell,
  useThreadStatus,
  useThreadVisibleTurnItems,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../../types";
import { Button } from "../ui/button";
import { useBackgroundTaskDetailStore } from "./backgroundTaskDetailStore";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  correctionState,
  type DetailPresentation,
  fileDeltaText,
  firstInstructionText,
  openSessionTarget,
  processStepLines,
  classifyRefreshFailure,
  promptNeedsFold,
  refreshStatusFromDetail,
  resolveSummaryBlock,
  shouldRefreshSummaryOnOpen,
  type SummaryRefreshStatus,
  totalDeltaText,
} from "./backgroundTaskDetail.logic";
import {
  backgroundWorkElapsedText,
  backgroundWorkRowStatusWord,
  isActiveBackgroundWork,
  type BackgroundWorkRowInput,
} from "./threadDetailsTasks.logic";

/** A block of the pane: a 12px label over its body. */
function Block(props: {
  readonly label: string;
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
  readonly name: string;
}) {
  return (
    <section className="ade-task-detail__block" data-detail-block={props.name}>
      <div className="ade-task-detail__label">
        <span>{props.label}</span>
        {props.trailing}
      </div>
      {props.children}
    </section>
  );
}

const ELSEWHERE_TEXT = "在另一台电脑上，打开会话查看";

function Empty(props: { readonly children: ReactNode }) {
  return <p className="ade-task-detail__empty">{props.children}</p>;
}

/**
 * The pane for one 后台任务 row. It mounts only while the pane is open, and the full-text
 * subscription of the row's thread (`useThreadVisibleTurnItems`) lives in this tree, so closing
 * the pane drops it.
 */
export function BackgroundTaskDetail(props: {
  readonly row: BackgroundWorkRowInput;
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly onClose: () => void;
  /** A column has a close control; a detail that covers the overview has a back control. */
  readonly placement: DetailPresentation;
}) {
  const { row, environmentId, parentThreadId } = props;
  const source = row.detail;
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const status = backgroundWorkRowStatusWord(row);
  const elapsed = backgroundWorkElapsedText(row, nowMs);
  const active = isActiveBackgroundWork(row.status);
  const thread = source?.thread ?? null;
  const threadEnvironmentId = thread?.environmentId ?? environmentId;
  const threadRef = thread === null ? null : scopeThreadRef(threadEnvironmentId, thread.threadId);

  const detailQuery = useEnvironmentQuery(
    source?.hasSummary === true && thread !== null
      ? orchestrationEnvironment.commandChildDetail({
          environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  const { refresh } = detailQuery;
  const revision = source?.revision ?? null;
  const readRevision = useRef(revision);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the one-shot detail again when the pushed summary row's revision moves
  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    refresh();
  }, [revision, refresh]);

  // Opening the pane asks the server to write the summary once; reading the detail never does.
  const canRefresh = useAtomValue(
    orchestrationEnvironment.refreshChildSummary.permissionAtom(environmentId),
  );
  const refreshSummary = useOrchestrationCommand(orchestrationEnvironment.refreshChildSummary, {
    reportFailure: false,
  });
  const [refreshed, setRefreshed] = useState<{
    readonly threadId: ThreadId | null;
    readonly status: SummaryRefreshStatus;
    readonly detail: ChildSummaryDetail | null;
    /** The detail read this answer came after; a newer read replaces the answer. */
    readonly readStamp: number;
  }>({ threadId: null, status: "idle", detail: null, readStamp: 0 });
  const requestedFor = useRef<ThreadId | null>(null);
  const currentThreadId = useRef<ThreadId | null>(null);
  const refreshThreadId = thread?.threadId ?? null;
  const readStamp = detailQuery.dataUpdatedAt;
  const startRefresh = async (threadId: ThreadId) => {
    requestedFor.current = threadId;
    setRefreshed({ threadId, status: "pending", detail: null, readStamp });
    const result = await refreshSummary({ environmentId, input: { threadId } });
    if (currentThreadId.current !== threadId) return;
    if (result._tag === "Failure") {
      setRefreshed({
        threadId,
        status: isAtomCommandInterrupted(result)
          ? "idle"
          : classifyRefreshFailure(squashAtomCommandFailure(result)),
        detail: null,
        readStamp,
      });
      return;
    }
    const next = result.value ?? null;
    setRefreshed({ threadId, status: refreshStatusFromDetail(next), detail: next, readStamp });
  };
  const hasSummarySource = source?.hasSummary === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one call when the pane opens on a thread; shouldRefreshSummaryOnOpen keeps later revisions and re-renders from asking again
  useEffect(() => {
    currentThreadId.current = refreshThreadId;
    if (
      refreshThreadId !== null &&
      shouldRefreshSummaryOnOpen({
        canRefresh,
        hasSummary: hasSummarySource,
        threadId: refreshThreadId,
        requestedFor: requestedFor.current,
      })
    ) {
      void startRefresh(refreshThreadId);
    }
  }, [canRefresh, hasSummarySource, refreshThreadId, startRefresh]);
  const refreshStatus: SummaryRefreshStatus =
    refreshed.threadId === refreshThreadId ? refreshed.status : "idle";
  // A refresh answer stands until the detail is read again after it.
  const detail: ChildSummaryDetail | null =
    refreshed.threadId === refreshThreadId &&
    refreshed.detail !== null &&
    refreshed.readStamp === detailQuery.dataUpdatedAt
      ? refreshed.detail
      : detailQuery.data;

  const items = useThreadVisibleTurnItems(threadRef);
  const threadStatus = useThreadStatus(threadRef);
  const shell = useThreadShell(threadRef);
  // The child's own provider session says whether a message folds into its turn or restarts it.
  const childProjection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const childSession =
    childProjection === null
      ? undefined
      : (childProjection.providerSessions.find(
          (entry) =>
            entry.id ===
            childProjection.providerThreads.find(
              (providerThread) =>
                providerThread.id === childProjection.thread.activeProviderThreadId,
            )?.providerSessionId,
        ) ?? childProjection.providerSessions.at(-1));
  const steps = processStepLines(items);
  const instruction = source?.prompt ?? firstInstructionText(items);
  const goal = detail?.goal.trim() || source?.goalSummary || null;
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const folds = instruction !== null && promptNeedsFold(instruction);

  const files = detail?.files ?? [];
  const summaryView = resolveSummaryBlock({
    summaryState: detail?.summaryState ?? "unknown",
    activityNote: detail?.activityNote ?? null,
    outlook: detail?.outlook ?? null,
    drift: detail?.drift ?? null,
    handback: detail?.handback ?? null,
    hasSummary: source?.hasSummary === true,
    refresh: refreshStatus,
    canRetry: canRefresh,
  });
  const branch = detail?.branch ?? source?.branch ?? null;
  const prNumber = detail?.prNumber ?? null;
  const elsewhere =
    thread !== null && threadEnvironmentId !== environmentId && threadStatus !== "live";
  const detailFailed = detailQuery.error !== null;

  const canOperate = useEnvironmentScope(threadEnvironmentId, AuthOrchestrationOperateScope);
  const correction = correctionState({
    hasThread: thread !== null,
    acceptsMessages: source?.acceptsMessages ?? false,
    canOperate,
    rowStatus: row.status,
    runtimeStatus: shell?.runtime?.status,
    supportsActiveSteering: childSession?.capabilities.turns.supportsActiveSteering,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = message.trim();
    if (!text || correction.kind !== "ready" || thread === null || sending) return;
    setSending(true);
    const result = await startTurn({
      environmentId: threadEnvironmentId,
      input: {
        threadId: thread.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text,
          attachments: [],
          senderThreadId: parentThreadId,
        },
        runtimeMode: shell?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: shell?.interactionMode ?? DEFAULT_INTERACTION_MODE,
        dispatchMode: "steer",
        createdAt: new Date().toISOString(),
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "无法发送给它",
          description: failure instanceof Error ? failure.message : "请稍后再试。",
        }),
      );
      return;
    }
    setMessage("");
  };

  const navigate = useNavigate();
  const openSession = () => {
    if (thread === null) return;
    if (openSessionTarget({ environmentId, childEnvironmentId: thread.environmentId }) === "page") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(threadEnvironmentId, thread.threadId)),
      });
      return;
    }
    const parent = scopeThreadRef(environmentId, parentThreadId);
    const rightPanel = useRightPanelStore.getState();
    rightPanel.openSideChat(parent, thread.threadId);
    // The side chat takes room beside the chat and can turn the overview into the right drawer.
    // That drawer, or a detail covering it, left open would hide the session just opened; the
    // store only closes the drawer when the panel was closed before, not on a second child.
    rightPanel.setThreadPanelOpen(parent, "popover", false);
    if (props.placement !== "column") props.onClose();
  };

  const covers = props.placement !== "column";
  const agentLine = [row.agentName, source?.modelName].filter(Boolean).join(" · ");
  const processTrailing =
    steps.length > 0 ? <span className="ade-task-detail__count">{steps.length} 步</span> : null;

  return (
    <div
      className="ade-task-detail"
      data-background-task-detail={row.id}
      data-placement={props.placement}
      // Only the user opening a row moves the focus here; a resize that remounts the detail leaves it.
      ref={(element) => {
        if (element !== null && useBackgroundTaskDetailStore.getState().takeDetailFocus()) {
          element.querySelector<HTMLElement>("[data-background-task-detail-back]")?.focus();
        }
      }}
    >
      <header className="ade-task-detail__head">
        {covers ? (
          <Button
            variant="ghost"
            size="xs"
            icon
            aria-label="返回列表"
            data-background-task-detail-close
            data-background-task-detail-back
            onClick={props.onClose}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <h3 className="ade-task-detail__title" id={`background-task-detail-title-${row.id}`}>
          {row.title}
        </h3>
        <span className="ade-task-detail__status">{status.label}</span>
        {covers ? null : (
          <Button
            variant="ghost"
            size="xs"
            icon
            aria-label="关闭详情"
            data-background-task-detail-close
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        )}
      </header>

      <Block name="goal" label="目标">
        {goal === null ? (
          <Empty>还没有写目标</Empty>
        ) : (
          <p className="ade-task-detail__text">{goal}</p>
        )}
      </Block>

      <Block name="instruction" label="交代原文">
        {instruction === null ? (
          <Empty>
            {thread === null && source?.prompt == null
              ? "这个智能体没有留下交代原文"
              : threadStatus === "live"
                ? "没有交代原文"
                : elsewhere
                  ? ELSEWHERE_TEXT
                  : "正在读取…"}
          </Empty>
        ) : (
          <>
            <p
              className="ade-task-detail__text ade-task-detail__prompt"
              data-folded={folds && !instructionOpen ? "" : undefined}
            >
              {instruction}
            </p>
            {folds ? (
              <button
                type="button"
                className="ade-task-detail__link ade-touch-target"
                aria-expanded={instructionOpen}
                onClick={() => setInstructionOpen((open) => !open)}
              >
                {instructionOpen ? "收起" : "展开全文"}
              </button>
            ) : null}
          </>
        )}
      </Block>

      <Block name="agent" label="智能体">
        <p className="ade-task-detail__line">
          {agentLine === "" ? "没有记录" : agentLine}
          {elapsed === null ? "" : ` · ${active ? "已运行" : "共运行"} ${elapsed}`}
        </p>
      </Block>

      <Block
        name="files"
        label="改了哪些文件"
        trailing={
          files.length > 0 ? (
            <span className="ade-task-detail__count">{totalDeltaText(files)}</span>
          ) : null
        }
      >
        {thread === null ? (
          <Empty>这个智能体不提供文件更改</Empty>
        ) : files.length > 0 ? (
          <ul className="ade-task-detail__files">
            {files.map((file) => (
              <li key={file.path}>
                <Tooltip>
                  <TooltipTrigger render={<span className="ade-task-detail__path" />}>
                    {file.path}
                  </TooltipTrigger>
                  <TooltipPopup side="top">{file.path}</TooltipPopup>
                </Tooltip>
                <span className="ade-task-detail__delta">{fileDeltaText(file)}</span>
              </li>
            ))}
          </ul>
        ) : detailFailed ? (
          <Empty>无法读取文件更改</Empty>
        ) : detailQuery.isSuccess ? (
          <Empty>还没有文件更改</Empty>
        ) : source?.hasSummary === true ? (
          <Empty>正在读取…</Empty>
        ) : (
          <Empty>这条没有文件更改的汇总</Empty>
        )}
      </Block>

      <Block name="vcs" label="分支和 PR">
        <p className="ade-task-detail__line">{branch ?? "无分支"}</p>
        <p className="ade-task-detail__line">{prNumber === null ? "无 PR" : `PR #${prNumber}`}</p>
      </Block>

      {summaryView === null ? null : (
        <Block name="summary" label="摘要">
          {summaryView.lines.map((line) =>
            line.key === "empty" ? (
              <Empty key={line.key}>{line.text}</Empty>
            ) : line.key === "failure" ? (
              <div key={line.key} className="ade-task-detail__failure">
                <p className="ade-task-detail__text" data-summary-line="failure">
                  {line.text}
                </p>
                {summaryView.retry && thread !== null ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-background-task-summary-retry
                    onClick={() => void startRefresh(thread.threadId)}
                  >
                    重试
                  </Button>
                ) : null}
              </div>
            ) : (
              <p key={line.key} className="ade-task-detail__text" data-summary-line={line.key}>
                {line.text}
              </p>
            ),
          )}
          {summaryView.drift === null ? null : (
            <p className="ade-task-detail__text" data-summary-line="drift">
              走偏：{summaryView.drift}
            </p>
          )}
          {summaryView.handback === null ? null : (
            <p className="ade-task-detail__text">交回核对：{summaryView.handback}</p>
          )}
        </Block>
      )}

      <Block name="process" label="过程" trailing={processTrailing}>
        {thread === null ? (
          <Empty>这个智能体不提供过程</Empty>
        ) : (
          <>
            <button
              type="button"
              className="ade-task-detail__fold ade-touch-target"
              aria-expanded={processOpen}
              onClick={() => setProcessOpen((open) => !open)}
            >
              <ChevronRightIcon className="ade-task-detail__chevron" aria-hidden />
              {processOpen ? "收起过程" : "展开过程"}
            </button>
            {processOpen ? (
              steps.length === 0 ? (
                <Empty>
                  {threadStatus === "live"
                    ? "还没有步骤"
                    : elsewhere
                      ? ELSEWHERE_TEXT
                      : "正在读取…"}
                </Empty>
              ) : (
                <ol className="ade-task-detail__steps">
                  {steps.map((step) => (
                    <li key={step.key}>{step.text}</li>
                  ))}
                </ol>
              )
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              data-background-task-detail-open-session
              onClick={openSession}
            >
              打开会话
            </Button>
          </>
        )}
      </Block>

      <form className="ade-task-detail__say" onSubmit={(event) => void send(event)}>
        <label htmlFor={`background-task-say-${row.id}`} className="ade-task-detail__label">
          跟它说一句
        </label>
        <Input
          id={`background-task-say-${row.id}`}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          placeholder={correction.kind === "ready" ? "回车立即发送" : undefined}
          disabled={correction.kind !== "ready" || sending}
          aria-describedby={`background-task-say-note-${row.id}`}
        />
        <p className="ade-task-detail__note" id={`background-task-say-note-${row.id}`}>
          {correction.kind === "ready" ? correction.note : correction.reason}
        </p>
      </form>
    </div>
  );
}
