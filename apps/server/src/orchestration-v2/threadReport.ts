import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

const EXCERPT_MAX_LENGTH = 400;
const CLOSING =
  "This is a T3 Code status notice you asked for with reportBack, not a message from the user. It needs no acknowledgement.";

export interface ThreadReport {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

type RunMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "runId" | "role" | "text" | "createdBy" | "senderThreadId"
>;

/** The creator's agent sent the message that started the run, and the user wrote nothing in it. */
export function creatorOwnsRun(
  creatorThreadId: ThreadId,
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  messages: ReadonlyArray<RunMessage>,
): boolean {
  const started = messages.find((message) => message.id === run.userMessageId);
  return (
    started?.senderThreadId === creatorThreadId &&
    !messages.some((message) => message.runId === run.id && message.createdBy === "user")
  );
}

function excerpt(text: string): string {
  if (text.length <= EXCERPT_MAX_LENGTH) return text;
  let end = EXCERPT_MAX_LENGTH;
  const previous = text.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function threadReport(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "title">;
  readonly environmentId: EnvironmentId;
  readonly run: Pick<OrchestrationV2Run, "id" | "status">;
  readonly messages: ReadonlyArray<RunMessage>;
}): ThreadReport {
  const { thread, run } = input;
  const failed = run.status === "failed";
  const reply = input.messages
    .findLast(
      (message) =>
        message.runId === run.id && message.role === "assistant" && message.text.trim() !== "",
    )
    ?.text.trim();
  const link = formatThreadLink(
    { environmentId: input.environmentId, threadId: thread.id },
    thread.title,
  );
  const label = reportLabel(thread.title);
  return {
    text: [
      `Thread ${link} (threadId ${thread.id}) ${failed ? "stopped with an error in" : "finished"} the run you started in it.`,
      reply === undefined
        ? "It wrote no reply in that run."
        : `Its last reply${reply.length > EXCERPT_MAX_LENGTH ? " begins" : ""}:\n${excerpt(reply)
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")}`,
      `Read the rest with t3_thread_read, threadId ${thread.id}. Send it more work with t3_thread_send.`,
      CLOSING,
    ].join("\n\n"),
    notification: {
      source: { kind: "thread_report", threadIds: [thread.id] },
      outcome: failed ? "failed" : "completed",
      summary: `Thread${label === undefined ? "" : ` "${label}"`} ${failed ? "failed" : "finished"}`,
    },
  };
}

function reportedThreadIds(notification: OrchestrationV2Notification | undefined) {
  return notification?.source.kind === "thread_report" ? notification.source.threadIds : [];
}

/** One notice for several reports, with the closing said once. */
function combineThreadReports(reports: ReadonlyArray<ThreadReport>): ThreadReport {
  const closing = `\n\n${CLOSING}`;
  return {
    text: [
      ...reports.map(({ text }) =>
        text.endsWith(closing) ? text.slice(0, -closing.length) : text,
      ),
      CLOSING,
    ].join("\n\n"),
    notification: {
      source: {
        kind: "thread_report",
        threadIds: [
          ...new Set(reports.flatMap((report) => reportedThreadIds(report.notification))),
        ],
      },
      outcome: reports.some((report) => report.notification.outcome === "failed")
        ? "failed"
        : "completed",
      summary: reports.map((report) => report.notification.summary).join("; "),
    },
  };
}

/**
 * The reports queued behind the one about to start, and that one's message rewritten to tell
 * them all, or undefined when it is not a report or no other report is waiting.
 */
export function gatheredThreadReports(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
):
  | {
      readonly message: OrchestrationV2ConversationMessage;
      readonly absorbed: ReadonlyArray<OrchestrationV2Run>;
    }
  | undefined {
  const reportOf = (candidate: OrchestrationV2Run) => {
    const message = projection.messages.find((entry) => entry.id === candidate.userMessageId);
    return message?.notification?.source.kind === "thread_report" ? message : undefined;
  };
  const message = reportOf(run);
  if (message?.notification === undefined) return undefined;
  const waiting = projection.runs
    .filter((candidate) => candidate.status === "queued" && candidate.id !== run.id)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .flatMap((candidate) => {
      const report = reportOf(candidate);
      return report?.notification === undefined
        ? []
        : [{ run: candidate, text: report.text, notification: report.notification }];
    });
  if (waiting.length === 0) return undefined;
  return {
    message: {
      ...message,
      ...combineThreadReports([
        { text: message.text, notification: message.notification },
        ...waiting,
      ]),
    },
    absorbed: waiting.map((entry) => entry.run),
  };
}
