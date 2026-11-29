import { SPEECH_TIDY_FAILED, type CommandAssistSpeech } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { speechTidyFailureMessage, speechTidyOutcome } from "./commandSpeechTidy.logic";

function speech(overrides: Partial<CommandAssistSpeech> = {}): CommandAssistSpeech {
  return {
    goal: "",
    done: "",
    avoid: "",
    tests: "",
    note: null,
    original: "把登录修一下",
    result: { _tag: "completed", text: "{}" },
    ...overrides,
  };
}

describe("speechTidyOutcome", () => {
  it("renders only the fields the reply filled", () => {
    expect(
      speechTidyOutcome(
        speech({ goal: "修好登录", done: " 登录成功 ", avoid: "", tests: "pnpm test" }),
      ),
    ).toEqual({
      _tag: "applied",
      text: "目标：修好登录\n做完：登录成功\n测试：pnpm test",
    });
  });

  it("keeps the original when the reply skipped, failed, or named nothing", () => {
    expect(speechTidyOutcome(speech({ result: { _tag: "skipped", reason: "off" } }))).toEqual({
      _tag: "skipped",
      reason: "没有可整理的内容",
    });
    expect(speechTidyOutcome(speech({ result: { _tag: "failed", reason: "请求超时" } }))).toEqual({
      _tag: "failed",
    });
    expect(speechTidyOutcome(speech({ goal: "   " }))).toEqual({ _tag: "failed" });
  });

  it("names the failure reason and falls back to the plain failure line", () => {
    expect(
      speechTidyFailureMessage(speech({ result: { _tag: "failed", reason: "请求超时" } })),
    ).toBe("请求超时");
    expect(speechTidyFailureMessage(speech({ result: { _tag: "failed", reason: "  " } }))).toBe(
      SPEECH_TIDY_FAILED,
    );
    expect(speechTidyFailureMessage(speech())).toBe(SPEECH_TIDY_FAILED);
  });
});
