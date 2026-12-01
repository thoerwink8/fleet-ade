import { assert, it } from "@effect/vitest";
import { BOT_HELD_T3_TOOL_NAMES } from "@t3tools/provider-core/server/botActionPolicy";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

const registeredToolNames = Effect.promise(async () => {
  const { readdir } = await import("node:fs/promises");
  const names = new Set<string>();
  for (const entry of await readdir(import.meta.dirname, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const module: Record<string, unknown> = await import(`./${entry.name}/tools.ts`);
    for (const exported of Object.values(module)) {
      if (Predicate.hasProperty(exported, "tools") && Predicate.isObject(exported.tools)) {
        for (const name of Object.keys(exported.tools)) names.add(name);
      }
    }
  }
  return names;
});

it.effect("every t3 tool the bot guard holds is a tool some toolkit registers", () =>
  Effect.gen(function* () {
    const known = yield* registeredToolNames;
    assert.isTrue(known.has("t3_project_delete"), "the scan found no toolkit tools");
    for (const name of BOT_HELD_T3_TOOL_NAMES) {
      assert.isTrue(
        known.has(name),
        `${name} is not a registered tool; update BOT_HELD_T3_TOOL_NAMES`,
      );
    }
  }),
);
