import {
  OrchestrationV2DispatchCommandError,
  OrchestrationV2RewindUndoFailureCode,
  type CommandId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { describeRequestFailure } from "@t3tools/client-runtime/errors";

type RewindUndoThread = Pick<
  OrchestrationV2AppThread,
  | "rewindUndo"
  | "rollbackUndoneRequestId"
  | "rollbackUndoInProgressRequestId"
  | "rollbackUndoFailure"
>;

/** What to show once a rewind this client started has finished. */
export type RewoundPlan =
  | { readonly kind: "none" }
  /** The agent cannot put its conversation back, so there is no button, only a sentence. */
  | { readonly kind: "unsupported" }
  | { readonly kind: "undoable"; readonly requestId: CommandId; readonly doneNote: string | null };

export const REWIND_UNDO_PROJECT_DIRECTORY_NOTE =
  "会话在项目目录里，回退时没动文件，所以只撤回了会话记录。";
export const REWIND_UNSUPPORTED_NOTICE = "已回退。这个智能体不支持撤销回退。";

/**
 * The follow-up for the rewind sent under `requestId`. Servers without `threadRewindUndo` never
 * write the record, and an older record (another rewind) is not this one's to undo.
 */
export function planRewoundNotice(input: {
  readonly supportsUndo: boolean;
  readonly thread: Pick<OrchestrationV2AppThread, "rewindUndo"> | null | undefined;
  readonly requestId: CommandId;
}): RewoundPlan {
  if (!input.supportsUndo) return { kind: "none" };
  const undo = input.thread?.rewindUndo;
  if (undo == null || undo.requestId !== input.requestId) return { kind: "none" };
  if (undo.provider.type === "unsupported") return { kind: "unsupported" };
  return {
    kind: "undoable",
    requestId: input.requestId,
    doneNote:
      undo.files.type === "untouched" && undo.files.reason === "project-directory"
        ? REWIND_UNDO_PROJECT_DIRECTORY_NOTE
        : null,
  };
}

const REWIND_UNDO_FAILURE_MESSAGES: Readonly<Record<OrchestrationV2RewindUndoFailureCode, string>> =
  {
    "rewind-undo-unavailable": "无法撤销回退：回退之后会话又有了新的变化。",
    "rewind-undo-expired": "无法撤销回退：已经超过可撤销的时间。",
    "thread-busy": "无法撤销回退：智能体正在运行，或这个会话还有操作在进行。请稍后再试。",
    "files-changed-since-rewind":
      "无法撤销回退：回退之后文件又被改过，撤销会覆盖这些改动，所以没有动文件。",
    "provider-unsupported": "这个智能体不支持撤销回退。",
    "rewind-undo-failed": "无法撤销回退。请重试；如果多次失败，请查看后台服务日志。",
  };

const isUndoFailureCode = Schema.is(OrchestrationV2RewindUndoFailureCode);
const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);

export function rewindUndoFailureMessage(code: OrchestrationV2RewindUndoFailureCode): string {
  return REWIND_UNDO_FAILURE_MESSAGES[code];
}

/** One sentence for a refused or failed undo, from the server's reason code when it sent one. */
export function formatRewindUndoFailure(error: unknown): string {
  if (
    isDispatchCommandError(error) ||
    (Predicate.isObject(error) && error._tag === "OrchestrationV2DispatchCommandError")
  ) {
    if ("code" in error && isUndoFailureCode(error.code)) {
      return REWIND_UNDO_FAILURE_MESSAGES[error.code];
    }
  }
  if (Predicate.isObject(error) && error._tag === "EnvironmentRpcUnavailableError") {
    return "此电脑暂时未连接。请重新连接后再撤销。";
  }
  const failure = describeRequestFailure(error);
  return failure instanceof Error && failure.message.length > 0
    ? failure.message
    : REWIND_UNDO_FAILURE_MESSAGES["rewind-undo-failed"];
}

export type RewindUndoOutcome =
  | { readonly kind: "pending" }
  | { readonly kind: "undone" }
  | { readonly kind: "failed"; readonly code: OrchestrationV2RewindUndoFailureCode };

/**
 * What the thread says about the undo of rewind `requestId`, read after the server accepted the
 * command (acceptance clears an earlier failure of the same rewind).
 */
export function classifyRewindUndoOutcome(
  thread: RewindUndoThread,
  requestId: CommandId,
): RewindUndoOutcome {
  if (thread.rollbackUndoneRequestId === requestId) return { kind: "undone" };
  if (thread.rollbackUndoInProgressRequestId === requestId) return { kind: "pending" };
  if (thread.rollbackUndoFailure?.requestId === requestId) {
    return { kind: "failed", code: thread.rollbackUndoFailure.code };
  }
  // Neither done, running nor failed, and the record is gone: newer work voided it.
  if (thread.rewindUndo?.requestId !== requestId) {
    return { kind: "failed", code: "rewind-undo-unavailable" };
  }
  return { kind: "pending" };
}

/**
 * Whether the draft still holds what the rewind put there, so undo may swap the earlier draft
 * back. Anything the person typed since is theirs and stays.
 */
export function canRestoreDraftAfterUndo(input: {
  readonly currentPrompt: string;
  readonly promptAfterRewind: string;
}): boolean {
  return input.currentPrompt === input.promptAfterRewind;
}
