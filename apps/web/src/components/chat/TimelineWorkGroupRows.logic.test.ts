import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_OUTPUT_SILENCE_MS,
  agentHeardFromAgent,
  agentOutputSilenceSince,
  formatAgentOutputSilence,
  thinkingRowPresentation,
} from "./TimelineWorkGroupRows.logic";

const since = "2026-01-01T00:00:00.000Z";
const startMs = Date.parse(since);

describe("agent output silence", () => {
  it("stays quiet until a running turn has produced nothing for the threshold", () => {
    expect(formatAgentOutputSilence(since, startMs + AGENT_OUTPUT_SILENCE_MS - 1, true)).toBeNull();
    expect(formatAgentOutputSilence(since, startMs + AGENT_OUTPUT_SILENCE_MS, true)).toBe(
      "已 1 分钟无输出",
    );
    expect(formatAgentOutputSilence(since, startMs + 90_000, true)).toBe("已 1 分钟无输出");
    expect(formatAgentOutputSilence(since, startMs + 5 * 60_000 + 3_000, true)).toBe(
      "已 5 分钟无输出",
    );
    expect(formatAgentOutputSilence(since, startMs + 11 * 60_000, false)).toBe(
      "已 11 分钟没有收到模型响应",
    );
    expect(formatAgentOutputSilence("not-a-time", startMs, true)).toBeNull();
  });

  it("holds the clock while output is in flight and resumes from the last output", () => {
    expect(
      agentOutputSilenceSince({
        turnStartedAt: since,
        agentOutputAt: ["2026-01-01T00:00:20.000Z"],
        outputInFlight: true,
      }),
    ).toBeNull();
    expect(
      agentOutputSilenceSince({
        turnStartedAt: since,
        agentOutputAt: ["2026-01-01T00:00:05.000Z", "2026-01-01T00:00:20.000Z"],
        outputInFlight: false,
      }),
    ).toBe("2026-01-01T00:00:20.000Z");
    expect(
      agentOutputSilenceSince({
        turnStartedAt: since,
        agentOutputAt: [],
        outputInFlight: false,
      }),
    ).toBe(since);
    expect(
      agentOutputSilenceSince({
        turnStartedAt: null,
        agentOutputAt: [],
        outputInFlight: false,
      }),
    ).toBeNull();
  });
});

describe("whether the turn has been heard from", () => {
  it("is no until some output was sent or is streaming, whatever the timestamps say", () => {
    expect(agentHeardFromAgent({ agentOutputAt: [], outputInFlight: false })).toBe(false);
    expect(
      agentHeardFromAgent({ agentOutputAt: ["2026-01-01T00:00:20.000Z"], outputInFlight: false }),
    ).toBe(true);
    // An output stamped at the turn start is still output; the clock value cannot tell them apart.
    expect(agentHeardFromAgent({ agentOutputAt: [since], outputInFlight: false })).toBe(true);
    expect(agentHeardFromAgent({ agentOutputAt: [], outputInFlight: true })).toBe(true);
    // No turn start and no output: nothing to count from, and still not heard.
    expect(
      agentOutputSilenceSince({ turnStartedAt: null, agentOutputAt: [], outputInFlight: false }),
    ).toBeNull();
    expect(agentHeardFromAgent({ agentOutputAt: [], outputInFlight: false })).toBe(false);
  });
});

describe("the live row label", () => {
  it("waits for the model until output, starting wins and is not a wait", () => {
    const none = { providerStartingLabel: null, liveAnswerPreview: null, live: true };
    expect(thinkingRowPresentation({ ...none, heardFromAgent: false })).toEqual({
      label: "等待模型响应",
      waiting: true,
      animated: true,
    });
    expect(thinkingRowPresentation({ ...none, heardFromAgent: true })).toEqual({
      label: "正在思考",
      waiting: false,
      animated: true,
    });
    expect(
      thinkingRowPresentation({
        heardFromAgent: false,
        providerStartingLabel: "正在启动 Grok",
        liveAnswerPreview: "在",
        live: true,
      }),
    ).toEqual({ label: "正在启动 Grok", waiting: false, animated: true });
    expect(
      thinkingRowPresentation({
        heardFromAgent: false,
        providerStartingLabel: null,
        liveAnswerPreview: "好的",
        live: true,
      }),
    ).toEqual({ label: "好的", waiting: true, animated: true });
  });

  it("does not animate the icon while an approval waits (live=false)", () => {
    for (const heardFromAgent of [false, true]) {
      expect(
        thinkingRowPresentation({
          heardFromAgent,
          providerStartingLabel: null,
          liveAnswerPreview: null,
          live: false,
        }).animated,
      ).toBe(false);
    }
  });
});
