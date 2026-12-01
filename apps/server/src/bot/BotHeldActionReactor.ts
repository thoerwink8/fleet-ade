import {
  CommandId,
  MessageId,
  type OrchestrationV2BotHeldAction,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";

export class BotHeldActionReactor extends Context.Service<
  BotHeldActionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/bot/BotHeldActionReactor") {}

const answerText = (held: OrchestrationV2BotHeldAction): string =>
  held.status === "approved"
    ? `A maintainer approved the action that was held (held action id ${held.id}): ${held.summary}. You may redo it now. The approval covers one run of exactly this action, for 24 hours.`
    : `A maintainer declined the action that was held (held action id ${held.id}): ${held.summary}. Do not retry it. Take another approach to what you were doing, or leave that part undone and say so in your open items.`;

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const handle: BotHeldActionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "bot.action-held") return;
      const held = event.payload;
      if (held.status !== "approved" && held.status !== "declined") return;
      // The bot may have rotated since it was held: the answer goes to where it works now.
      const bot = yield* projections.getBot(held.botId);
      if (bot === null || bot.status === "retired") return;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-held-action:${held.id}:${held.status}`),
        threadId: bot.currentThreadId,
        messageId: MessageId.make(`message:bot-held-action:${held.id}:${held.status}`),
        text: answerText(held),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telling a bot about a held action's answer failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: BotHeldActionReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot held action event stream failed", { cause }),
        ),
      ),
    );

  return { start, handle } satisfies BotHeldActionReactor["Service"];
});

export const layer = Layer.effect(BotHeldActionReactor, make);
