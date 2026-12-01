import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { BotAction } from "./botActionPolicy.ts";

export interface BotActionGuardInput {
  /** The thread that is about to act. A child or rotated thread counts as its bot. */
  readonly threadId: ThreadId;
  readonly action: BotAction;
  /**
   * What the action acts on when the action text does not say, such as the project a delete
   * tool names. It is part of the permit: approving a delete of one project allows no other.
   */
  readonly target?: string;
}

export type BotActionGuardVerdict =
  | { readonly decision: "allow" }
  | {
      readonly decision: "hold";
      readonly heldActionId: string;
      /** Shown to the model as the refusal: held, not to be retried, what to do instead. */
      readonly message: string;
    };

export class BotActionGuardError extends Schema.TaggedError<BotActionGuardError>()(
  "BotActionGuardError",
  { threadId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not check this action against the bot guard.";
  }
}

export const isBotActionGuardError = Schema.is(BotActionGuardError);

/**
 * Adapters ask this before a bot runs a shell command, a third-party MCP tool or one of our own
 * held tools. It has no default: a build that forgets the real guard fails to start instead of
 * letting everything through. A failed check is the caller's to refuse: allowing an action nobody
 * could classify is the one wrong answer.
 */
export class BotActionGuard extends Context.Service<
  BotActionGuard,
  {
    readonly check: (
      input: BotActionGuardInput,
    ) => Effect.Effect<BotActionGuardVerdict, BotActionGuardError>;
  }
>()("@t3tools/provider-core/server/BotActionGuard") {}

/**
 * Judges nothing. Only for tests and callers outside the server that have no bots, where no
 * thread is ever a bot's; a server build must never use it.
 */
export const layerAllowAll = Layer.succeed(BotActionGuard, {
  check: Effect.fn("BotActionGuard.allowAll")(function* () {
    return { decision: "allow" } as const;
  }),
});
