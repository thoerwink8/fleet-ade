import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ChildSummaryListItem } from "./childSummary.ts";

const decode = Schema.decodeUnknownSync(ChildSummaryListItem);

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
});
