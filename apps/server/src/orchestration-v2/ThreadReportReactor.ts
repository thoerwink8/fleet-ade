import { CommandId, MessageId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { creatorOwnsRun, threadReport } from "./threadReport.ts";

/** Tells a thread's creator when a run that creator started in it stops, if it asked to be told. */
export class ThreadReportReactor extends Context.Service<
  ThreadReportReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadReportReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environmentId = yield* ServerEnvironment.ServerEnvironmentIdentity.pipe(
    Effect.flatMap((identity) => identity.getEnvironmentId),
  );

  // Runs for every domain event; most return before any read. Interrupted, cancelled and waiting
  // runs report nothing: the user stopped them, or the user must answer.
  const handle: ThreadReportReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated") return;
      const run = event.payload;
      if (run.status !== "completed" && run.status !== "failed") return;
      const thread = yield* projections.getThread(event.threadId);
      const creatorThreadId = thread.creatorThreadId;
      if (thread.reportsToCreator !== true || creatorThreadId === undefined) return;
      const { messages } = yield* projections.getThreadRecords(thread.id, ["messages"], {
        messageRunIds: [run.id],
      });
      if (!creatorOwnsRun(creatorThreadId, run, messages)) return;
      const creator = yield* projections.getThreadShell(creatorThreadId);
      // A deleted creator reads as null.
      if (creator === null || creator.archivedAt !== null) return;
      const key = `${thread.id}:${run.id}`;
      yield* engine.dispatch({
        type: "message.dispatch",
        // One report per run: a later update of the ended run replays this command.
        commandId: CommandId.make(`server:thread-report:${key}`),
        threadId: creatorThreadId,
        messageId: MessageId.make(`message:thread-report:${key}`),
        ...threadReport({ thread, environmentId, run, messages }),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting a stopped run to the thread's creator failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: ThreadReportReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread report event stream failed", { cause }),
        ),
      ),
    );

  return { start, handle } satisfies ThreadReportReactor["Service"];
});

export const layer = Layer.effect(ThreadReportReactor, make);
