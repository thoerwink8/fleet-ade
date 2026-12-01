import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as BotActionGuard from "./BotActionGuard.ts";

const threadId = ThreadId.make("thread:link");
const input: BotActionGuard.BotActionGuardInput = {
  threadId,
  action: { kind: "shell", command: "git push --force origin main" },
};

it.effect("a link with no guard installed fails the check", () =>
  Effect.gen(function* () {
    const link = yield* BotActionGuard.BotActionGuardLink;
    const exit = yield* Effect.exit(link.check(input));
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.isTrue(Exit.findErrorOption(exit)._tag === "Some");
    }
  }).pipe(Effect.provide(BotActionGuard.layerLink)),
);

it.effect("a link with no guard installed cannot say who owns a thread", () =>
  Effect.gen(function* () {
    const link = yield* BotActionGuard.BotActionGuardLink;
    const error = yield* Effect.flip(link.ownership(threadId));
    assert.isTrue(BotActionGuard.isGuardNotInstalled(error));
  }).pipe(Effect.provide(BotActionGuard.layerLink)),
);

it.effect("the allow-all link reports a plain thread and allows the action", () =>
  Effect.gen(function* () {
    const link = yield* BotActionGuard.BotActionGuardLink;
    assert.deepEqual(yield* link.ownership(threadId), { kind: "plain" });
    assert.deepEqual(yield* link.check(input), { decision: "allow" });
  }).pipe(Effect.provide(BotActionGuard.layerLinkAllowAll)),
);

it.effect("a link asks the guard installed into it", () =>
  Effect.gen(function* () {
    const link = yield* BotActionGuard.BotActionGuardLink;
    const asked: Array<BotActionGuard.BotActionGuardInput> = [];
    yield* link.install({
      check: (checked) => {
        asked.push(checked);
        return Effect.succeed({
          decision: "hold",
          heldActionId: "held:1",
          message: "held",
        });
      },
      ownership: () => Effect.succeed({ kind: "bot" }),
    });
    const verdict = yield* link.check(input);
    assert.deepEqual(verdict, { decision: "hold", heldActionId: "held:1", message: "held" });
    assert.deepEqual(asked, [input]);
  }).pipe(Effect.provide(BotActionGuard.layerLink)),
);
