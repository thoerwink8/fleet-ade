import type {
  CheckpointScopeId,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

export interface ThreadDeletionPlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export interface ThreadPurgePlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export const planThreadDeletion = Effect.fn("ThreadDeletion.planThreadDeletion")(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "attempts"
    | "nodes"
    | "runtimeRequests"
    | "subagents"
    | "providerSessions"
    | "providerThreads"
    | "providerTurns"
  >;
  readonly cascadeRootId?: ThreadId;
  readonly attachmentIds?: ReadonlyArray<string>;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly effectScope?: string;
}): Effect.fn.Return<ThreadDeletionPlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const effects: Array<PendingOrchestrationEffectV2> = [];
  let current = projection;
  const emitEvent = Effect.fn("ThreadDeletion.emitEvent")(function* <
    Event extends OrchestrationV2DomainEvent,
  >(event: Omit<Event, "id">) {
    const id = yield* idAllocator.allocate.event({
      threadId: event.threadId,
      commandId: command.commandId,
    });
    const withId = { ...event, id } as Event;
    events.push(withId);
    if (withId.type === "run.updated") {
      current = {
        ...current,
        runs: current.runs.map((run) => (run.id === withId.payload.id ? withId.payload : run)),
      };
    }
    if (withId.type === "subagent.updated") {
      current = {
        ...current,
        subagents: current.subagents.map((task) =>
          task.id === withId.payload.id ? withId.payload : task,
        ),
      };
    }
  });

  yield* emitEvent<Extract<OrchestrationV2DomainEvent, { readonly type: "thread.deleted" }>>({
    type: "thread.deleted",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    cascadeRootId: input.cascadeRootId ?? command.threadId,
    payload: {
      ...projection.thread,
      deletedAt: projection.thread.deletedAt ?? now,
      pendingRollback: null,
      titleRegeneration: null,
      updatedAt: now,
    },
  });

  const activeRuns = projection.runs.filter((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );
  const activeRunById = new Map(activeRuns.map((run) => [run.id, run]));
  for (const run of activeRuns) {
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    });
  }
  for (const attempt of projection.attempts) {
    const run = activeRunById.get(attempt.runId);
    if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running")) {
      continue;
    }
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: attempt.runId,
      nodeId: attempt.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  for (const node of projection.nodes) {
    const run = node.runId === null ? undefined : activeRunById.get(node.runId);
    if (run === undefined || !["pending", "running", "waiting"].includes(node.status)) {
      continue;
    }
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: node.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }
  for (const request of projection.runtimeRequests.filter(
    (request) => request.status === "pending",
  )) {
    yield* emitEvent({
      type: "runtime-request.updated",
      threadId: command.threadId,
      nodeId: request.nodeId,
      occurredAt: now,
      payload: {
        ...request,
        status: "cancelled",
        responseCapability: { type: "not_resumable", reason: "The thread was deleted." },
        resolvedAt: now,
      },
    });
  }

  const cohortRunIds = new Set([
    ...current.runs.filter((run) => run.delegatedCompletion !== undefined).map((run) => run.id),
    ...current.subagents
      .filter((task) => task.origin === "app_owned" && task.runId !== null)
      .map((task) => task.runId!),
  ]);
  for (const parentRunId of cohortRunIds) {
    // Use the projected cancellation so disposing a cohort cannot revive its run.
    const parentRun = current.runs.find((run) => run.id === parentRunId);
    if (parentRun === undefined) continue;
    const cohort = parentRun.delegatedCompletion;
    const tasks = current.subagents.filter(
      (task) => task.origin === "app_owned" && task.runId === parentRunId,
    );
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          disposition: "disposed",
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        },
      },
    });
    for (const task of tasks) {
      if (
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "disposed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
  }

  const effectScope = input.effectScope ?? command.commandId;
  for (const session of projection.providerSessions) {
    // An errored session can still own a reusable live runtime.
    if (session.status === "stopped") continue;
    yield* emitEvent({
      type: "provider-session.detached",
      threadId: command.threadId,
      driver: session.driver,
      providerInstanceId: session.providerInstanceId,
      occurredAt: now,
      payload: {
        providerSessionId: session.id,
        detachedAt: now,
        reason: "Thread deleted.",
      },
    });
    effects.push({
      id: `effect:${effectScope}:provider-session.detach:${session.id}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: {
        type: "provider-session.detach",
        providerSessionId: session.id,
        projection: {
          providerThreads: projection.providerThreads.filter(
            (providerThread) => providerThread.providerSessionId === session.id,
          ),
          providerTurns: projection.providerTurns.filter(
            (providerTurn) =>
              providerTurn.status === "running" &&
              projection.providerThreads.some(
                (providerThread) =>
                  providerThread.id === providerTurn.providerThreadId &&
                  providerThread.providerSessionId === session.id,
              ),
          ),
        },
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      },
    });
  }
  effects.push({
    id: `effect:${effectScope}:terminal.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "terminal.cleanup", keepHistory: true },
  });
  effects.push({
    id: `effect:${effectScope}:preview.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "preview.cleanup" },
  });
  return { events, effects };
});

export const planThreadPurge = Effect.fn("ThreadDeletion.planThreadPurge")(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "thread.purge" }>;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "bot">;
  readonly attachmentIds: ReadonlyArray<string>;
  /** Checkpoint scopes no other thread uses; their refs go with the thread. */
  readonly checkpointScopes: ReadonlyArray<{
    readonly scopeId: CheckpointScopeId;
    readonly cwd: string;
  }>;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly effectScope?: string;
}): Effect.fn.Return<ThreadPurgePlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  // A purged thread can no longer be a bot's home: its bot retires in the same
  // transaction, freeing the thread slot of the unique index.
  if (projection.bot != null && projection.bot.currentThreadId === command.threadId) {
    const botEventId = yield* idAllocator.allocate.event({
      threadId: command.threadId,
      commandId: command.commandId,
    });
    events.push({
      id: botEventId,
      type: "bot.retired",
      threadId: command.threadId,
      occurredAt: now,
      payload: { ...projection.bot, status: "retired", updatedAt: now },
    });
  }
  const eventId = yield* idAllocator.allocate.event({
    threadId: command.threadId,
    commandId: command.commandId,
  });
  events.push({
    id: eventId,
    type: "thread.purged",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    payload: {
      ...projection.thread,
      updatedAt: now,
    },
  });
  const effectScope = input.effectScope ?? command.commandId;
  const effects: Array<PendingOrchestrationEffectV2> = [
    {
      id: `effect:${effectScope}:scheduled-tasks.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "scheduled-tasks.cleanup" },
    },
    {
      id: `effect:${effectScope}:terminal.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "terminal.cleanup" },
    },
  ];
  const attachmentIds = Array.from(new Set(input.attachmentIds));
  if (attachmentIds.length > 0) {
    effects.push({
      id: `effect:${effectScope}:attachment.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "attachment.cleanup", attachmentIds },
    });
  }
  if (input.checkpointScopes.length > 0) {
    effects.push({
      id: `effect:${effectScope}:checkpoint-refs.purge`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "checkpoint-refs.purge", scopes: input.checkpointScopes },
    });
  }
  return { events, effects };
});
