import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { BotAction } from "./botActionPolicy.ts";

export interface BotActionGuardInput {
  /** The thread that is about to act. A child or rotated thread counts as its bot. */
  readonly threadId: ThreadId;
  readonly action: BotAction;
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
 * held tools. The default allows everything; the server supplies the real guard, which does
 * nothing for a thread that is not a bot's. A failed check is the caller's to refuse: allowing
 * an action nobody could classify is the one wrong answer.
 */
export class BotActionGuard extends Context.Reference<{
  readonly check: (
    input: BotActionGuardInput,
  ) => Effect.Effect<BotActionGuardVerdict, BotActionGuardError>;
}>("@t3tools/provider-core/server/BotActionGuard", {
  defaultValue: () => ({ check: () => Effect.succeed({ decision: "allow" }) }),
}) {}
