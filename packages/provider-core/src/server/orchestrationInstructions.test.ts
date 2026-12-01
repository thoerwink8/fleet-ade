import { assert, describe, it } from "@effect/vitest";

import { buildBotPreambleSections } from "./botPreamble.ts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  botPreamblePromptText,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 orchestration instructions", () => {
  it("reach prompt-carried providers only until the first delivery", () => {
    const firstRun = t3OrchestrationPrompt({
      prompt: "Check the login screen.",
      hasT3Mcp: true,
      orchestrationDelivered: false,
    });
    assert.include(firstRun, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        orchestrationDelivered: true,
      }),
      "Check the login screen.",
    );
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: false,
        orchestrationDelivered: false,
      }),
      "Check the login screen.",
    );
  });

  it("reach system-prompt providers only when the session has T3 tools", () => {
    assert.equal(t3OrchestrationSystemPrompt(true), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.isUndefined(t3OrchestrationSystemPrompt(false));
  });

  it("reach ACP agents again when tool access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: false } as const;
    const withTools = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasT3Mcp: true },
      previousState: state,
    });
    assert.include(withTools, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withTools, "## T3 Code devices");
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
  });

  it("leaves a non-bot ACP prompt unchanged and prefixes a bot preamble on later turns", () => {
    const state = { interactionMode: "default" as const, hasT3Mcp: false };
    const plain = t3AcpPromptWithInstructions({ prompt: "Open the gate.", state });
    assert.equal(t3AcpPromptWithInstructions({ prompt: "Open the gate.", state }), plain);
    assert.equal(plain.includes("SOUL"), false);
    const preamble = botPreamblePromptText(
      buildBotPreambleSections({
        toolsText: "",
        soul: "Keep the gate closed.",
        name: "Herald",
        memory: "remember this",
        rules: "Do not spend money.",
      }),
    );
    assert.isDefined(preamble);
    const first = t3AcpPromptWithInstructions({
      prompt: "Check in.",
      state,
      botPreamble: preamble,
    });
    assert.equal(first.includes("## SOUL.md\n\nKeep the gate closed."), true);
    assert.equal(first.includes("<user_request>\nCheck in.\n</user_request>"), true);
    assert.isBelow(first.indexOf("## SOUL.md"), first.indexOf("<user_request>"));
    // An ordinary turn after delivery stays bare, so the history does not grow per turn.
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Check in again.",
        state,
        previousState: state,
        botPreamble: preamble,
        previousBotPreamble: preamble,
      }),
      "Check in again.",
    );
    const wake = t3AcpPromptWithInstructions({
      prompt: "A child finished.",
      state,
      previousState: state,
      botPreamble: preamble,
      previousBotPreamble: preamble,
      wake: true,
    });
    assert.equal(wake.startsWith("## SOUL.md\n\nKeep the gate closed."), true);
    assert.equal(wake.endsWith("\n\nA child finished."), true);
    assert.equal(wake.includes("<t3_code_instructions>"), false);
    const changed = t3AcpPromptWithInstructions({
      prompt: "After edit.",
      state,
      previousState: state,
      botPreamble: preamble,
      previousBotPreamble: "an older preamble",
    });
    assert.equal(changed.startsWith("## SOUL.md\n\nKeep the gate closed."), true);
    const afterCompaction = t3AcpPromptWithInstructions({
      prompt: "After compact.",
      state,
      botPreamble: preamble,
    });
    assert.equal(afterCompaction.includes("## SOUL.md\n\nKeep the gate closed."), true);
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "/compact",
        state,
        previousState: state,
        botPreamble: preamble,
        wake: true,
      }),
      "/compact",
    );
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "After pause.", state, previousState: state }),
      "After pause.",
    );
  });
});
