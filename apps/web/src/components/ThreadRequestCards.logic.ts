import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
  type PendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import * as DateTime from "effect/DateTime";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";

/** The custom property the open session's composer publishes: its height, for floating cards to stay above. */
export const COMPOSER_INSET_BOTTOM_VAR = "--composer-inset-bottom";

/** Cards stacked at once; the rest are counted, not drawn. */
export const MAX_REQUEST_CARDS = 3;

/** A direct answer offers at most this many options; a longer list is answered in its session. */
export const MAX_DIRECT_ANSWER_OPTIONS = 4;

export type ThreadRequestCardShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "title"
  | "archivedAt"
  | "lineage"
  | "snoozedUntil"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
> & {
  readonly source: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

export interface ThreadRequestCandidate {
  /** Thread and request together, so a thread's next request is a new card. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly kind: "approval" | "input";
  readonly requestId: RuntimeRequestId;
  /** Only the person can answer it (a secret or a link), so the card never answers for them. */
  readonly userOnly: boolean;
  readonly createdAtMs: number;
}

export function requestCardKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): string {
  return `${scopedThreadKey({ environmentId, threadId })}\n${requestId}`;
}

/**
 * Which waiting requests get a card, oldest first (the one waiting longest is the one a person
 * is most likely blocked on). Only a thread's own request counts: a subagent's surfaces on its
 * parent. The open thread answers in its composer, and threads that stay quiet in the list
 * (archived, snoozed, on a disconnected computer) stay quiet here.
 */
export function selectRequestCards(input: {
  readonly threads: ReadonlyArray<ThreadRequestCardShell>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly openThreadKey: string | null;
  readonly dismissedKeys: ReadonlySet<string>;
  readonly now: string;
  readonly limit?: number;
}): { readonly cards: ReadonlyArray<ThreadRequestCandidate>; readonly overflow: number } {
  const candidates: ThreadRequestCandidate[] = [];
  for (const thread of input.threads) {
    const request = thread.source.pendingRuntimeRequest;
    if (request === null) continue;
    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
    if (!input.liveEnvironmentIds.has(thread.environmentId)) continue;
    const threadKey = scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
    if (threadKey === input.openThreadKey) continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    const key = requestCardKey(thread.environmentId, thread.id, request.id);
    if (input.dismissedKeys.has(key)) continue;
    candidates.push({
      key,
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      kind: request.kind === "user_input" ? "input" : "approval",
      requestId: request.id,
      userOnly: request.userOnly === true,
      createdAtMs: DateTime.toEpochMillis(request.createdAt),
    });
  }
  candidates.sort(
    (left, right) => left.createdAtMs - right.createdAtMs || left.key.localeCompare(right.key),
  );
  const limit = input.limit ?? MAX_REQUEST_CARDS;
  return { cards: candidates.slice(0, limit), overflow: Math.max(0, candidates.length - limit) };
}

export type RequestCardContent =
  | { readonly kind: "approval"; readonly approval: ThreadPendingApproval }
  | {
      readonly kind: "input";
      readonly request: ThreadPendingUserInput;
      /** The question and options a click can answer, or null when only the session can. */
      readonly quickAnswer: {
        readonly questionId: string;
        readonly question: string;
        readonly options: ReadonlyArray<{
          readonly label: string;
          readonly description: string;
          readonly answer: PendingUserInputAnswer;
        }>;
      } | null;
    };

/**
 * What a card shows for one request, read from the thread's own projection. Null while the
 * projection has not arrived or no longer lists the request as pending (answered elsewhere).
 */
export function resolveRequestCardContent(
  pending: PendingThreadRequests | null,
  candidate: Pick<ThreadRequestCandidate, "kind" | "requestId" | "userOnly">,
): RequestCardContent | null {
  if (pending === null) return null;
  if (candidate.kind === "approval") {
    const approval = pending.approvals.find((entry) => entry.requestId === candidate.requestId);
    return approval === undefined ? null : { kind: "approval", approval };
  }
  const request = pending.userInputs.find((entry) => entry.requestId === candidate.requestId);
  if (request === undefined) return null;
  const [question, ...rest] = request.questions;
  const answerable =
    !candidate.userOnly &&
    request.responseCapability !== "not_resumable" &&
    question !== undefined &&
    rest.length === 0 &&
    !question.multiSelect &&
    question.options.length > 0 &&
    question.options.length <= MAX_DIRECT_ANSWER_OPTIONS;
  if (!answerable) return { kind: "input", request, quickAnswer: null };
  const options = question.options.flatMap((option) => {
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: togglePendingUserInputOptionSelection(
        question,
        undefined,
        option.value ?? option.label,
      ),
    });
    const answer = answers?.[question.id];
    return answer === undefined
      ? []
      : [{ label: option.label, description: option.description, answer }];
  });
  return {
    kind: "input",
    request,
    quickAnswer:
      options.length === question.options.length
        ? { questionId: question.id, question: question.question, options }
        : null,
  };
}

/**
 * What a refused answer means. Only the server saying the request is resolved is "answered
 * elsewhere"; a request that was cancelled, expired or not found just ended, and so is one this
 * client's own list already dropped. Any other failure is the answer's own and the card stays.
 */
export function classifyAnswerRefusal(
  failureMessage: string,
  stillPending: boolean,
): "answered" | "ended" | "failed" {
  if (/Runtime request \S+ is resolved/u.test(failureMessage)) return "answered";
  if (/Runtime request \S+ (is (cancelled|expired)|was not found)/u.test(failureMessage))
    return "ended";
  return stillPending ? "failed" : "ended";
}

/**
 * A card that went away without the person touching it was answered on another device when its
 * request resolved; a cancelled or expired one just ended, and a projection that never loaded
 * says nothing. The shell can drop the request before the projection catches up, so a request
 * still listed as pending counts as answered too.
 */
export function requestLeftAsAnswered(status: string | undefined): boolean {
  return status === "resolved" || status === "pending";
}

/**
 * Whether this composer takes the cards' strip. Only the main session in front does: a side chat
 * is a second composer, and a session kept behind settings, behind a maximized right panel or
 * mid-rewind sits in an inert tree, where a docked card could not be clicked.
 */
export function takesRequestCardsSlot(input: {
  readonly draftHero: boolean;
  readonly embedded: boolean;
  readonly backgroundThread: boolean;
  readonly rightPanelMaximized: boolean;
  readonly rewinding: boolean;
}): boolean {
  return !(
    input.draftHero ||
    input.embedded ||
    input.backgroundThread ||
    input.rightPanelMaximized ||
    input.rewinding
  );
}
