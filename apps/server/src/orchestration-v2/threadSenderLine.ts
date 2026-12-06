import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2LinkedSender,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type AgentSender = { readonly threadId: ThreadId } | OrchestrationV2LinkedSender;
type SentMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "senderThreadId" | "linkedSender" | "text"
>;
type ReceivingThread = Pick<OrchestrationV2AppThread, "id" | "lineage" | "delegatedFrom">;

/**
 * The other thread whose agent sent this message with a T3 tool. Null when a person typed it,
 * and for a delegated task's brief and follow-ups, which it answers through its result.
 */
function messageAgentSender(message: SentMessage, thread: ReceivingThread): AgentSender | null {
  if (message.createdBy !== "agent" || message.creationSource !== "mcp") return null;
  // Native slash commands must remain at the start of the prompt.
  if (message.text.trimStart().startsWith("/")) return null;
  const linked = message.linkedSender;
  if (linked !== undefined) {
    const origin = thread.delegatedFrom;
    return origin != null &&
      origin.environmentId === linked.environmentId &&
      origin.threadId === linked.threadId
      ? null
      : linked;
  }
  const senderId = message.senderThreadId;
  if (senderId === undefined || senderId === thread.id) return null;
  return thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId === senderId
    ? null
    : { threadId: senderId };
}

/** The prompt a provider reads for a message, under its sender line when it has one. */
export const withSenderLine = (senderLine: string | null, text: string): string =>
  senderLine === null ? text : `${senderLine}\n\n${text}`;

/** One line: a thread title cannot end it or start another, because link labels drop brackets and newlines. */
export function threadSenderLine(input: {
  readonly sender: AgentSender;
  readonly hereEnvironmentId: EnvironmentId;
  readonly localTitle: string | undefined;
}): string {
  const { sender } = input;
  if ("environmentId" in sender) {
    const link = formatThreadLink(sender, sender.title);
    return `[From the agent in thread ${link} on a linked environment (threadId ${sender.threadId}, environmentId ${sender.environmentId}), not typed by the user. To answer it: t3_thread_send with that environmentId.]`;
  }
  const link = formatThreadLink(
    { environmentId: input.hereEnvironmentId, threadId: sender.threadId },
    input.localTitle,
  );
  return `[From the agent in thread ${link} (threadId ${sender.threadId}), not typed by the user. To answer it: t3_thread_send.]`;
}

/** The sender line for a message on its way to a provider, or null. A thread id is read only when the message has a sender. */
export const makeThreadSenderLine = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const hereEnvironmentId = yield* ServerEnvironment.ServerEnvironmentIdentity.pipe(
    Effect.flatMap((identity) => identity.getEnvironmentId),
  );
  return Effect.fn("ThreadSenderLine.forMessage")(function* (
    message: SentMessage,
    receiving: ReceivingThread | ThreadId,
  ) {
    if (message.senderThreadId === undefined && message.linkedSender === undefined) return null;
    const thread =
      typeof receiving === "string" ? yield* projectionStore.getThreadShell(receiving) : receiving;
    const sender = thread === null ? null : messageAgentSender(message, thread);
    if (sender === null) return null;
    return threadSenderLine({
      sender,
      hereEnvironmentId,
      localTitle:
        "environmentId" in sender
          ? undefined
          : (yield* projectionStore.getThreadTitles([sender.threadId]))[sender.threadId],
    });
  });
});
