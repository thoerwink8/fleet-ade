import { assert, it } from "@effect/vitest";
import { BOT_HELD_T3_TOOL_NAMES } from "@t3tools/provider-core/server/botActionPolicy";

import { ProjectToolkit } from "./tools.ts";

it("every t3 tool the bot guard holds is a real tool name", () => {
  const known = new Set(Object.keys(ProjectToolkit.tools));
  for (const name of BOT_HELD_T3_TOOL_NAMES) {
    assert.isTrue(
      known.has(name),
      `${name} is not a registered tool; update BOT_HELD_T3_TOOL_NAMES`,
    );
  }
});
