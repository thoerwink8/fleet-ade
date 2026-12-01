// @effect-diagnostics nodeBuiltinImport:off -- the fingerprint is a pure, synchronous hash.
import * as NodeCrypto from "node:crypto";

import {
  BotHeldActionId,
  CommandId,
  type OrchestrationV2Bot,
  type OrchestrationV2BotHeldAction,
  type OrchestrationV2BotHeldActionTarget,
  type ThreadId,
} from "@t3tools/contracts";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import {
  type BotAction,
  classifyBotAction,
  type BotActionDecision,
} from "@t3tools/provider-core/server/botActionPolicy";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** A rotation chain or lineage that is longer than this is treated as not the bot's. */
const MAX_THREAD_HOPS = 32;

type Held = Extract<BotActionDecision, { decision: "hold" }>;

/** Same action text, same fingerprint. The bot's id is not in it: permits are looked up per bot. */
const fingerprintOf = (action: BotAction, target: string | undefined): string => {
  const identity =
    action.kind === "shell"
      ? ["shell", action.command.trim()]
      : action.kind === "mcp"
        ? ["mcp", action.server, action.tool]
        : ["t3-tool", action.name, target ?? null];
  return NodeCrypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
};

const refusalText = (held: Held, heldActionId: string): string =>
  [
    `This action was held and did not run: ${held.summary}.`,
    `It needs a maintainer's approval first (held action id: ${heldActionId}).`,
    "Do not retry it, and do not split it up or rewrite it as a script to get around the hold.",
    "Add it to your open items, the list of work you still owe, and continue with other work.",
    "If the maintainer approves you will get a message saying you may redo it; if they decline you will get a message to find another way.",
  ].join(" ");

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const failed = (threadId: ThreadId) => (cause: unknown) =>
    new BotActionGuard.BotActionGuardError({ threadId, cause });

  const newCommandId = randomUuidV4.pipe(Effect.map((uuid) => CommandId.make(`server:${uuid}`)));

  // Who acts for whom changes only when a bot row does, so the answers are kept until one is
  // written: no bot at all is one read, and a thread's bot is found once.
  let seenRevision = -1;
  let anyLiveBot: boolean | undefined;
  const ownerOfThread = new Map<ThreadId, OrchestrationV2Bot["id"] | null>();
  const forgetIfChanged = () => {
    const revision = ProjectionStore.currentBotRevision();
    if (revision !== seenRevision) {
      seenRevision = revision;
      anyLiveBot = undefined;
      ownerOfThread.clear();
    }
    return revision;
  };

  /**
   * The bot a thread acts for: the live bot whose current thread it is, else the bot it was
   * rotated to, else the same question about its parent thread and then its root. A child task
   * therefore cannot do what its parent bot may not. Every thread passed on the way has the
   * same answer.
   */
  const findBotOfThread = Effect.fn("BotActionGuard.findBotOfThread")(function* (start: ThreadId) {
    const seen = new Set<ThreadId>();
    let next: ThreadId | null = start;
    let root: ThreadId | null = null;
    while (next !== null && !seen.has(next) && seen.size < MAX_THREAD_HOPS) {
      const threadId: ThreadId = next;
      seen.add(threadId);
      const current: OrchestrationV2Bot | null = yield* projections.getLiveBotByThread(threadId);
      if (current !== null) return { botId: current.id, seen };
      const thread = yield* projections.getThread(threadId);
      if (thread.rotatedTo != null) {
        const successor: OrchestrationV2Bot | null = yield* projections.getBot(
          thread.rotatedTo.botId,
        );
        if (successor !== null && successor.status !== "retired") {
          return { botId: successor.id, seen };
        }
      }
      root ??= thread.lineage.rootThreadId;
      next = thread.lineage.parentThreadId ?? (seen.has(root) ? null : root);
    }
    return { botId: null, seen };
  });

  const botOfThread = Effect.fn("BotActionGuard.botOfThread")(function* (start: ThreadId) {
    const revision = forgetIfChanged();
    if (anyLiveBot === false) return null;
    if (anyLiveBot === undefined) {
      const found = yield* projections.hasLiveBots;
      // A bot written while this ran may not be in what was read.
      if (ProjectionStore.currentBotRevision() === revision) anyLiveBot = found;
      if (!found) return null;
    }
    const cached = ownerOfThread.get(start);
    if (cached !== undefined) return cached;
    const { botId, seen } = yield* findBotOfThread(start);
    if (ProjectionStore.currentBotRevision() === revision) {
      for (const threadId of seen) ownerOfThread.set(threadId, botId);
    }
    return botId;
  });

  /** Spends one approved permit for this action, or returns false when none is left. */
  const consumePermit = Effect.fn("BotActionGuard.consumePermit")(function* (
    botId: OrchestrationV2Bot["id"],
    fingerprint: string,
  ) {
    const approved = yield* projections.listBotHeldActions({
      botId,
      statuses: ["approved"],
      fingerprint,
    });
    for (const held of approved) {
      const result = yield* orchestrator.dispatch({
        type: "bot.held-action.consume",
        commandId: yield* newCommandId,
        threadId: held.threadId,
        heldActionId: held.id,
      });
      // The command spends the permit under the thread's lock: of two racing callers only one
      // gets the event that says consumed.
      if (
        result.storedEvents.some(
          ({ event }) =>
            event.type === "bot.action-held" &&
            event.payload.id === held.id &&
            event.payload.status === "consumed",
        )
      ) {
        return true;
      }
    }
    return false;
  });

  const recordHold = Effect.fn("BotActionGuard.recordHold")(function* (
    botId: OrchestrationV2Bot["id"],
    threadId: ThreadId,
    held: Held,
    action: OrchestrationV2BotHeldActionTarget,
    fingerprint: string,
  ) {
    const heldActionId = BotHeldActionId.make(`bot-held:${yield* randomUuidV4}`);
    const pendingFor = projections
      .listBotHeldActions({ botId, statuses: ["pending"], fingerprint })
      .pipe(Effect.map((rows): OrchestrationV2BotHeldAction | undefined => rows[0]));
    yield* orchestrator.dispatch({
      type: "bot.held-action.record",
      commandId: yield* newCommandId,
      threadId,
      heldActionId,
      botId,
      category: held.category,
      ruleId: held.ruleId,
      summary: held.summary,
      action,
      fingerprint,
    });
    // A repeat hit records nothing new; the id the model is told is the pending one.
    const pending = yield* pendingFor;
    if (pending === undefined) {
      return yield* new BotActionGuard.BotActionGuardError({
        threadId,
        cause: "The held action was not recorded.",
      });
    }
    return pending.id;
  });

  const ownership = Effect.fn("BotActionGuard.ownership")(function* (threadId: ThreadId) {
    return { kind: (yield* botOfThread(threadId)) === null ? "plain" : "bot" } as const;
  });
  const ownershipChecked = (threadId: ThreadId) =>
    ownership(threadId).pipe(Effect.mapError(failed(threadId)));
  const check = Effect.fn("BotActionGuard.check")(
    function* ({ threadId, action, target }: BotActionGuard.BotActionGuardInput) {
      const botId = yield* botOfThread(threadId);
      if (botId === null) return { decision: "allow" } as const;
      const classified = classifyBotAction(action);
      if (classified.decision === "allow") return { decision: "allow" } as const;
      // The record says which object it was, so the maintainer approves that one.
      const decision =
        target === undefined
          ? classified
          : { ...classified, summary: `${classified.summary} (target: ${target})` };
      const fingerprint = fingerprintOf(action, target);
      if (yield* consumePermit(botId, fingerprint)) return { decision: "allow" } as const;
      const heldActionId = yield* recordHold(
        botId,
        threadId,
        decision,
        action.kind === "t3-tool" && target !== undefined ? { ...action, target } : action,
        fingerprint,
      );
      return {
        decision: "hold",
        heldActionId,
        message: refusalText(decision, heldActionId),
      } as const;
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.mapError((cause) =>
          BotActionGuard.isBotActionGuardError(cause) ? cause : failed(threadId)(cause),
        ),
      ),
  );

  return { check, ownership: ownershipChecked };
});

export const layer = Layer.effect(BotActionGuard.BotActionGuard, make);

/** The guard the server runs: it is also installed into the link the adapters hold. */
export const layerLinked = Layer.effect(
  BotActionGuard.BotActionGuard,
  Effect.gen(function* () {
    const guard = yield* make;
    const link = yield* BotActionGuard.BotActionGuardLink;
    yield* link.install(guard);
    return guard;
  }),
);
