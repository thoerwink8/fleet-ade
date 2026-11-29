import { SPEECH_TIDY_FAILED, type CommandAssistSpeech } from "@t3tools/contracts";

export type SpeechTidyOutcome =
  | { readonly _tag: "skipped"; readonly reason: string }
  | { readonly _tag: "applied"; readonly text: string }
  | { readonly _tag: "failed" };

const SPEECH_LINES: ReadonlyArray<readonly ["goal" | "done" | "avoid" | "tests", string]> = [
  ["goal", "目标"],
  ["done", "做完"],
  ["avoid", "别碰"],
  ["tests", "测试"],
];

/** The filled fields, one per line. Empty when the reply named nothing. */
export function renderTidiedSpeech(
  speech: Pick<CommandAssistSpeech, "goal" | "done" | "avoid" | "tests">,
): string {
  return SPEECH_LINES.flatMap(([key, label]) => {
    const value = speech[key].trim();
    return value.length > 0 ? [`${label}：${value}`] : [];
  }).join("\n");
}

/**
 * The tidy reply replaces the draft only when it filled a field. A skipped reply, a failure, or a
 * reply that named nothing leaves the draft untouched, so the dictated text is never lost.
 */
export function speechTidyOutcome(speech: CommandAssistSpeech): SpeechTidyOutcome {
  if (speech.result._tag === "skipped") {
    return { _tag: "skipped", reason: "没有可整理的内容" };
  }
  if (speech.result._tag === "failed") return { _tag: "failed" };
  const text = renderTidiedSpeech(speech);
  return text.length > 0 ? { _tag: "applied", text } : { _tag: "failed" };
}

export function speechTidyFailureMessage(speech: CommandAssistSpeech): string {
  return speech.result._tag === "failed" && speech.result.reason.trim().length > 0
    ? speech.result.reason
    : SPEECH_TIDY_FAILED;
}
