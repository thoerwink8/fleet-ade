import type { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ProviderAdapterProtocolError } from "./ProviderAdapter.ts";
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

export type BotThreadOwnership = { readonly kind: "bot" | "plain" };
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
    readonly ownership: (
      threadId: ThreadId,
    ) => Effect.Effect<BotThreadOwnership, BotActionGuardError>;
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
  ownership: Effect.fn("BotActionGuard.allowAllOwnership")(function* () {
    return { kind: "plain" } as const;
  }),
});

type BotActionGuardShape = Context.Service.Shape<typeof BotActionGuard>;

const GUARD_NOT_INSTALLED = "No bot guard has been installed in this process.";

/** True when the link failed because the server has not installed the guard yet, not because a check broke. */
export const isGuardNotInstalled = (error: BotActionGuardError): boolean =>
  error.cause === GUARD_NOT_INSTALLED;

export const ownershipForLaunch = Effect.fn("BotActionGuard.ownershipForLaunch")(function* (
  guard: Pick<BotActionGuardShape, "ownership">,
  threadId: ThreadId,
  driver: ProviderDriverKind,
) {
  return yield* guard.ownership(threadId).pipe(
    Effect.catch((cause) =>
      isGuardNotInstalled(cause)
        ? Effect.succeed({ kind: "plain" } as const)
        : Effect.fail(
            new ProviderAdapterProtocolError({
              driver,
              detail: "Could not determine bot thread ownership",
              cause,
            }),
          ),
    ),
  );
});

type BotActionGuardLinkShape = {
  readonly install: (guard: BotActionGuardShape) => Effect.Effect<void>;
  readonly check: BotActionGuardShape["check"];
  readonly ownership: BotActionGuardShape["ownership"];
};

const makeLink = (): BotActionGuardLinkShape => {
  let installed: BotActionGuardShape | undefined;
  return {
    install: (guard) =>
      Effect.sync(() => {
        installed = guard;
      }),
    check: (input) =>
      installed === undefined
        ? Effect.fail(
            new BotActionGuardError({ threadId: input.threadId, cause: GUARD_NOT_INSTALLED }),
          )
        : installed.check(input),
    ownership: (threadId) =>
      installed === undefined
        ? Effect.fail(new BotActionGuardError({ threadId, cause: GUARD_NOT_INSTALLED }))
        : installed.ownership(threadId),
  };
};

/**
 * Adapters hold this link, not the guard: the guard needs the orchestrator, which needs them.
 * The runtime installs the real guard. Until then every check fails, which callers refuse.
 * Share one layer reference so both sides see the same link.
 */
export class BotActionGuardLink extends Context.Reference<BotActionGuardLinkShape>(
  "@t3tools/provider-core/server/BotActionGuard/BotActionGuardLink",
  { defaultValue: makeLink },
) {}

export const layerLink = Layer.sync(BotActionGuardLink, makeLink);

/** The allow-all guard, installed into the link adapters actually read. For tests. */
export const layerLinkAllowAll = Layer.effect(
  BotActionGuardLink,
  Effect.gen(function* () {
    const link = yield* BotActionGuardLink;
    yield* link.install(yield* BotActionGuard);
    return link;
  }).pipe(Effect.provide(Layer.mergeAll(layerAllowAll, layerLink))),
);
