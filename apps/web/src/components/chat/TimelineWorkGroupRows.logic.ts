import { formatDuration } from "@t3tools/shared/orchestrationTiming";

function formatWorkingTimer(startIso: string, endIso: string): string | null {
  const startedAtMs = Date.parse(startIso);
  const endedAtMs = Date.parse(endIso);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds} 秒`;
  }

  return formatDuration(elapsedSeconds * 1_000);
}

export function formatWorkingTimerNow(startIso: string): string {
  return formatWorkingTimer(startIso, new Date().toISOString()) ?? "0 秒";
}

export const AGENT_OUTPUT_SILENCE_MS = 60_000;

export function formatAgentOutputSilence(
  silenceSinceIso: string,
  nowMs: number,
  heardFromAgent: boolean,
): string | null {
  const startedAtMs = Date.parse(silenceSinceIso);
  if (!Number.isFinite(startedAtMs)) return null;
  const silentMs = nowMs - startedAtMs;
  if (silentMs < AGENT_OUTPUT_SILENCE_MS) return null;
  // Whole minutes, so the line changes once a minute and never claims the agent is stuck.
  const minutes = Math.floor(silentMs / 60_000);
  return heardFromAgent ? `已 ${minutes} 分钟无输出` : `已 ${minutes} 分钟没有收到模型响应`;
}

/** Whether this turn has produced any output at all (sent, or still streaming in). */
export function agentHeardFromAgent(input: {
  readonly agentOutputAt: readonly string[];
  readonly outputInFlight: boolean;
}): boolean {
  return input.outputInFlight || input.agentOutputAt.length > 0;
}

/** The live row's label and icon tone. Starting wins over the wait; the wait only before any output. */
export function thinkingRowPresentation(input: {
  readonly heardFromAgent: boolean;
  readonly providerStartingLabel: string | null;
  readonly liveAnswerPreview: string | null;
  /** False while an approval waits: nothing is running, so the icon must not animate. */
  readonly live: boolean;
}): { readonly label: string; readonly waiting: boolean; readonly animated: boolean } {
  const waiting = !input.heardFromAgent && input.providerStartingLabel === null;
  return {
    label:
      input.providerStartingLabel ??
      input.liveAnswerPreview ??
      (input.heardFromAgent ? "正在思考" : "等待模型响应"),
    waiting,
    animated: input.live,
  };
}

export function agentOutputSilenceSince(input: {
  readonly turnStartedAt: string | null;
  readonly agentOutputAt: readonly string[];
  readonly outputInFlight: boolean;
}): string | null {
  if (input.outputInFlight) return null;
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestIso: string | null = null;
  for (const iso of input.agentOutputAt) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || ms < latestMs) continue;
    latestMs = ms;
    latestIso = iso;
  }
  if (latestIso !== null) return latestIso;
  if (input.turnStartedAt !== null && Number.isFinite(Date.parse(input.turnStartedAt))) {
    return input.turnStartedAt;
  }
  return null;
}
