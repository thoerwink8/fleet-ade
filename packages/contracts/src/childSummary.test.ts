import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ChildSummaryDetail, ChildSummaryListItem } from "./childSummary.ts";

const decode = Schema.decodeUnknownSync(ChildSummaryListItem);
const decodeDetail = Schema.decodeUnknownSync(ChildSummaryDetail);

const legacyRow = {
  threadId: "thread:child",
  parentThreadId: "thread:parent",
  revision: 1,
  phase: "在做",
  reason: "在跑",
  conclusion: null,
  needsYou: false,
  activity: "正在启动",
  goalSummary: "把登录改好",
  grandchildCount: 0,
  grandchildNote: null,
  createdAtMs: 0,
  updatedAt: "2026-11-19T00:00:00.000Z",
};

describe("ChildSummaryListItem", () => {
  it("decodes a row written before the agent field existed", () => {
    const decoded = decode(legacyRow);
    expect(decoded.agent).toBeUndefined();
    expect(
      decode({
        ...legacyRow,
        agent: { provider: "Codex", model: "GPT-6 Astra" },
      }).agent,
    ).toEqual({ provider: "Codex", model: "GPT-6 Astra" });
  });

  it("decodes a pull request row written before url, title, and isDraft existed", () => {
    const decoded = decode({ ...legacyRow, pr: { number: 461, state: "open" } });
    expect(decoded.pr).toEqual({ number: 461, state: "open" });
  });

  it("carries the pull request's url, title, and isDraft when the server sends them", () => {
    const decoded = decode({
      ...legacyRow,
      pr: {
        number: 461,
        state: "open",
        url: "https://github.com/thoerwink8/fleet-ade/pull/461",
        title: "child session pull request rows",
        isDraft: true,
      },
    });
    expect(decoded.pr).toEqual({
      number: 461,
      state: "open",
      url: "https://github.com/thoerwink8/fleet-ade/pull/461",
      title: "child session pull request rows",
      isDraft: true,
    });
  });
});

describe("ChildSummaryDetail", () => {
  it("decodes a detail from a server that sends no assist state", () => {
    const decoded = decodeDetail({
      ...legacyRow,
      goal: "把登录改好",
      avoid: "没有写别碰",
      files: [],
      latestCommand: null,
      branch: null,
      prNumber: null,
      outlook: null,
    });
    expect(decoded.summaryState).toBe("unknown");
    expect(decoded.activityNote).toBeNull();
    expect(decoded.drift).toBeNull();
    expect(decoded.summaryFailure).toBeNull();
  });
});
