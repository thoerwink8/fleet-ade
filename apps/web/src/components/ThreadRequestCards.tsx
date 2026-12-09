import { useAtomValue } from "@effect/atom-react";
import { fullAccessOverrideExplanation } from "@t3tools/client-runtime/state/thread-requests";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { readThreadShell, useQuietThreadProjection, useQuietThreadShells } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { isThreadWindow } from "../threadWindow";
import { buildThreadRouteParams } from "../threadRoutes";
import { ComposerPendingApprovalActions } from "./chat/ComposerPendingApprovalActions";
import {
  classifyAnswerRefusal,
  requestLeftAsAnswered,
  selectRequestCards,
  resolveRequestCardContent,
  type ThreadRequestCandidate,
} from "./ThreadRequestCards.logic";
import { useRequestCardsSlot } from "./ThreadRequestCards.slot";
import { Badge } from "./ui/badge";
import { Button, InlineButton } from "./ui/button";
import { toastManager } from "./ui/toast";

/**
 * A question or approval an agent in another session waits on, answerable where you are.
 * The answer goes through the same commands the session's own composer uses.
 */
export function ThreadRequestCards() {
  // A window that shows one session has no other sessions to answer for.
  return isThreadWindow ? null : <ThreadRequestCardStack />;
}

function ThreadRequestCardStack() {
  const threads = useQuietThreadShells();
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const openRef = useThreadRouteRef();
  const now = useNowMinute();
  const dock = useRequestCardsSlot();
  const openThreadKey = openRef === null ? null : scopedThreadKey(openRef);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  // Cards the person closed or answered themselves: their going is not news.
  const handledKeys = useRef(new Set<string>());
  const shown = useRef(new Map<string, ThreadRequestCandidate>());
  // The last state each card saw its request in; the card is gone by the time its going is noticed.
  const lastStatus = useRef(new Map<string, string | undefined>());

  const { cards, overflow } = selectRequestCards({
    threads,
    liveEnvironmentIds,
    openThreadKey,
    dismissedKeys,
    now,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the person when a card they did not touch went away because another device answered
  useEffect(() => {
    const current = new Map(cards.map((card) => [card.key, card]));
    for (const [key, card] of shown.current) {
      if (current.has(key) || handledKeys.current.has(key)) continue;
      const ref = scopeThreadRef(card.environmentId, card.threadId);
      // Opening the session answers it there, and a card pushed out by newer ones is still waiting.
      if (scopedThreadKey(ref) === openThreadKey) continue;
      if (readThreadShell(ref)?.source.pendingRuntimeRequest?.id === card.requestId) continue;
      if (requestLeftAsAnswered(lastStatus.current.get(key))) {
        toastManager.add({
          type: "info",
          title: "已在别处回答",
          description: `“${card.title}”的${card.kind === "approval" ? "审批" : "问题"}已经有人回答。`,
        });
      }
    }
    for (const key of lastStatus.current.keys()) {
      if (!current.has(key)) lastStatus.current.delete(key);
    }
    shown.current = current;
  });

  if (cards.length === 0 && overflow === 0) return null;
  // Docked above the open session's composer the cards take their own room in the column; the
  // floating stack is for screens without a composer, where nothing sits under it.
  const stack = (
    <section
      aria-label="其他会话在等你"
      data-request-cards={dock === null ? "floating" : "docked"}
      className={
        dock === null
          ? "pointer-events-none fixed inset-x-4 top-[calc(var(--workspace-topbar-height)+0.5rem)] z-50 flex max-h-[calc(100dvh-var(--workspace-topbar-height)-var(--composer-inset-bottom,0px)-2rem)] flex-col gap-2 overflow-y-auto p-1 sm:inset-x-auto sm:top-auto sm:right-7 sm:bottom-[calc(var(--composer-inset-bottom,0px)+1rem)] sm:w-[22.5rem]"
          : "flex max-h-[min(24rem,40dvh)] flex-col gap-2 overflow-y-auto p-1"
      }
    >
      {cards.map((card) => (
        <RequestCard
          key={card.key}
          candidate={card}
          onStatus={(status) => {
            lastStatus.current.set(card.key, status);
          }}
          onHandled={(handled) => {
            if (handled) handledKeys.current.add(card.key);
            else handledKeys.current.delete(card.key);
          }}
          onDismiss={() => {
            handledKeys.current.add(card.key);
            setDismissedKeys((existing) => new Set(existing).add(card.key));
          }}
        />
      ))}
      {overflow > 0 ? (
        <Badge variant="outline" className="pointer-events-auto shrink-0 self-end">
          还有 {overflow} 个待回答
        </Badge>
      ) : null}
    </section>
  );
  return dock === null ? stack : createPortal(stack, dock);
}

const RequestCard = memo(function RequestCard({
  candidate,
  onHandled,
  onDismiss,
  onStatus,
}: {
  readonly candidate: ThreadRequestCandidate;
  readonly onStatus: (status: string | undefined) => void;
  readonly onHandled: (handled: boolean) => void;
  readonly onDismiss: () => void;
}) {
  const { environmentId, threadId, requestId } = candidate;
  const router = useRouter();
  const ref = scopeThreadRef(environmentId, threadId);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const content = resolveRequestCardContent(pending, candidate);
  const status = useQuietThreadProjection(ref)?.projection.runtimeRequests.find(
    (request) => request.id === requestId,
  )?.status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the stack the request's last state, which it reads after this card is gone
  useEffect(() => {
    onStatus(status);
  }, [onStatus, status]);
  const canRespond = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Loaded and no longer listed: answered elsewhere, and the shell is about to drop the card.
  if (pending !== null && content === null) return null;

  const openThread = () =>
    void router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });

  const settle = async (
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
    fallback: string,
  ) => {
    if (!canRespond || responding) return;
    setResponding(true);
    setError(null);
    // Answered here or refused because it was answered elsewhere, the card goes quietly either way.
    onHandled(true);
    const result = await send();
    setResponding(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const message = failure instanceof Error ? failure.message : fallback;
    const stillPending = readThreadShell(ref)?.source.pendingRuntimeRequest?.id === requestId;
    const refusal = classifyAnswerRefusal(message, stillPending);
    if (refusal !== "failed") {
      const what = candidate.kind === "approval" ? "审批" : "问题";
      toastManager.add({
        type: "info",
        title: refusal === "answered" ? "已在别处回答" : "这个请求已结束",
        description:
          refusal === "answered"
            ? `“${candidate.title}”的${what}已经有人回答。`
            : `“${candidate.title}”的${what}不再等你了。`,
      });
      return;
    }
    onHandled(false);
    setError(message);
  };

  const answerApproval = (id: RuntimeRequestId, decision: ProviderApprovalDecision) =>
    settle(
      () => respondToApproval({ environmentId, input: { threadId, requestId: id, decision } }),
      "无法提交审批决定。",
    );
  const answerQuestion = (questionId: string, answer: unknown) =>
    settle(
      () =>
        respondToUserInput({
          environmentId,
          input: { threadId, requestId, answers: { [questionId]: answer } },
        }),
      "无法提交输入。",
    );

  return (
    <section
      aria-label={`${candidate.title} 在等你`}
      className="pointer-events-auto flex flex-col gap-2 rounded-xl border border-border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 text-xs [--inline-button-text-align:left] [--inline-button-white-space:normal]">
          <InlineButton
            tone="muted"
            onClick={openThread}
            title="打开这个会话"
            className="max-w-full"
          >
            <span className="line-clamp-2 break-words">{candidate.title}</span>
          </InlineButton>
        </div>
        <Button
          variant="ghost"
          size="xs"
          icon
          aria-label="关闭这张卡片"
          title="关闭这张卡片，会话里仍在等你"
          onClick={onDismiss}
        >
          <XIcon />
        </Button>
      </div>
      {content === null ? (
        <p className="text-xs text-muted-foreground">正在读取…</p>
      ) : content.kind === "approval" ? (
        <>
          <p className="text-xs text-muted-foreground">需要你批准</p>
          <pre
            tabIndex={0}
            className="max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-xs"
          >
            {content.approval.detail || content.approval.requestKind}
          </pre>
          {content.approval.reason ? (
            <p className="text-xs text-muted-foreground">{content.approval.reason}</p>
          ) : null}
          {content.approval.fullAccessOverride ? (
            <p className="text-xs text-muted-foreground">
              {fullAccessOverrideExplanation(content.approval.fullAccessOverride)}
            </p>
          ) : null}
          {content.approval.responseCapability === "live" ? (
            <div className="flex flex-wrap gap-2">
              <ComposerPendingApprovalActions
                presentation="inline"
                requestId={content.approval.requestId}
                isResponding={responding}
                canRespond
                disabled={!canRespond}
                options={content.approval.options}
                onRespondToApproval={answerApproval}
              />
            </div>
          ) : (
            <p className="text-xs text-warning">这一轮已经结束，无法继续操作。</p>
          )}
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {content.request.questions[0]?.header ?? "需要你回答"}
          </p>
          <p className="line-clamp-4 break-words">{content.request.questions[0]?.question}</p>
          {content.quickAnswer === null ? (
            <div>
              <Button size="sm" variant="secondary" onClick={openThread}>
                去会话回答
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {content.quickAnswer.options.map((option) => (
                <Button
                  key={option.label}
                  size="sm"
                  variant="secondary"
                  disabled={!canRespond || responding}
                  title={option.description}
                  onClick={() =>
                    void answerQuestion(
                      (content.quickAnswer as NonNullable<typeof content.quickAnswer>).questionId,
                      option.answer,
                    )
                  }
                >
                  {option.label}
                </Button>
              ))}
            </div>
          )}
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
});
