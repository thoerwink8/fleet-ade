import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyAnswerRefusal,
  requestLeftAsAnswered,
  MAX_REQUEST_CARDS,
  requestCardKey,
  resolveRequestCardContent,
  selectRequestCards,
  takesRequestCardsSlot,
  type ThreadRequestCardShell,
} from "./ThreadRequestCards.logic";

describe("takesRequestCardsSlot", () => {
  const front = {
    draftHero: false,
    embedded: false,
    backgroundThread: false,
    rightPanelMaximized: false,
    rewinding: false,
  };

  it("lets the main session in front take the strip", () => {
    expect(takesRequestCardsSlot(front)).toBe(true);
  });

  it.each([
    ["the draft hero", { draftHero: true }],
    ["a side chat", { embedded: true }],
    ["a session kept behind settings", { backgroundThread: true }],
    ["a maximized right panel", { rightPanelMaximized: true }],
    ["a rewind in progress", { rewinding: true }],
  ])("keeps the strip from %s", (_name, override) => {
    expect(takesRequestCardsSlot({ ...front, ...override })).toBe(false);
  });
});

const env = EnvironmentId.make("env-a");
const NOW = "2026-06-20T12:00:00.000Z";

function shell(
  id: string,
  request: { readonly kind: string; readonly at: string; readonly userOnly?: boolean } | null,
  overrides: Partial<ThreadRequestCardShell> = {},
): ThreadRequestCardShell {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    title: `会话 ${id}`,
    archivedAt: null,
    lineage: { relationshipToParent: "none" },
    snoozedUntil: null,
    hasPendingApprovals: request !== null && request.kind !== "user_input",
    hasPendingUserInput: request?.kind === "user_input",
    pendingSubagentRequest: null,
    source: {
      pendingRuntimeRequest:
        request === null
          ? null
          : {
              id: RuntimeRequestId.make(`req-${id}`),
              kind: request.kind,
              createdAt: DateTime.makeUnsafe(request.at),
              ...(request.userOnly === undefined ? {} : { userOnly: request.userOnly }),
            },
    },
    ...overrides,
  } as unknown as ThreadRequestCardShell;
}

const base = {
  liveEnvironmentIds: new Set([env]),
  openThreadKey: null,
  dismissedKeys: new Set<string>(),
  now: NOW,
};

describe("selectRequestCards", () => {
  it("orders by how long a request has waited, keeps three, and counts the rest", () => {
    const threads = [
      shell("d", { kind: "user_input", at: "2026-06-20T10:04:00.000Z" }),
      shell("a", { kind: "command", at: "2026-06-20T10:01:00.000Z" }),
      shell("c", { kind: "user_input", at: "2026-06-20T10:03:00.000Z" }),
      shell("b", { kind: "file-change", at: "2026-06-20T10:02:00.000Z" }),
      shell("e", { kind: "user_input", at: "2026-06-20T10:05:00.000Z" }),
    ];
    const { cards, overflow } = selectRequestCards({ ...base, threads });
    expect(MAX_REQUEST_CARDS).toBe(3);
    expect(cards.map((card) => card.threadId)).toEqual(["a", "b", "c"]);
    expect(cards.map((card) => card.kind)).toEqual(["approval", "approval", "input"]);
    expect(overflow).toBe(2);
  });

  it("leaves out the open thread, which answers in its composer", () => {
    const threads = [
      shell("a", { kind: "command", at: "2026-06-20T10:01:00.000Z" }),
      shell("b", { kind: "command", at: "2026-06-20T10:02:00.000Z" }),
    ];
    const { cards } = selectRequestCards({
      ...base,
      threads,
      openThreadKey: scopedThreadKey({ environmentId: env, threadId: ThreadId.make("a") }),
    });
    expect(cards.map((card) => card.threadId)).toEqual(["b"]);
  });

  it("drops a card once the thread no longer waits, wherever it was answered", () => {
    const waiting = shell("a", { kind: "user_input", at: "2026-06-20T10:01:00.000Z" });
    expect(selectRequestCards({ ...base, threads: [waiting] }).cards).toHaveLength(1);
    const answered = shell("a", null);
    expect(selectRequestCards({ ...base, threads: [answered] })).toEqual({
      cards: [],
      overflow: 0,
    });
  });

  it("gives a thread's next request its own card after the previous one was closed", () => {
    const first = shell("a", { kind: "command", at: "2026-06-20T10:01:00.000Z" });
    const [card] = selectRequestCards({ ...base, threads: [first] }).cards;
    const dismissedKeys = new Set([card!.key]);
    expect(selectRequestCards({ ...base, threads: [first], dismissedKeys }).cards).toEqual([]);
    const next = {
      ...first,
      source: {
        pendingRuntimeRequest: {
          ...first.source.pendingRuntimeRequest!,
          id: RuntimeRequestId.make("req-next"),
        },
      },
    } as ThreadRequestCardShell;
    expect(selectRequestCards({ ...base, threads: [next], dismissedKeys }).cards).toHaveLength(1);
  });

  it("does not count closed cards toward the overflow", () => {
    const threads = ["a", "b", "c", "d"].map((id, index) =>
      shell(id, { kind: "command", at: `2026-06-20T10:0${index}:00.000Z` }),
    );
    const dismissedKeys = new Set([
      requestCardKey(env, ThreadId.make("a"), RuntimeRequestId.make("req-a")),
    ]);
    const { cards, overflow } = selectRequestCards({ ...base, threads, dismissedKeys });
    expect(cards.map((card) => card.threadId)).toEqual(["b", "c", "d"]);
    expect(overflow).toBe(0);
  });

  it("stays quiet for threads the list keeps quiet", () => {
    const at = "2026-06-20T10:01:00.000Z";
    const threads = [
      shell("archived", { kind: "command", at }, { archivedAt: at }),
      shell("subagent", { kind: "command", at }, {
        lineage: { relationshipToParent: "subagent" },
      } as never),
      shell("offline", { kind: "command", at }, { environmentId: EnvironmentId.make("env-b") }),
      // Snoozed after the question came in: "ask me later". A newer question would wake it.
      shell("snoozed", { kind: "user_input", at }, {
        snoozedUntil: "2026-06-21T00:00:00.000Z",
        snoozedAt: "2026-06-20T11:00:00.000Z",
      } as never),
      shell("auth", { kind: "auth_refresh", at }),
    ];
    expect(selectRequestCards({ ...base, threads }).cards).toEqual([]);
  });
});

function projectionWith(questions: ReadonlyArray<Record<string, unknown>>, requestId: string) {
  return derivePendingThreadRequests({
    runtimeRequests: [
      {
        id: RuntimeRequestId.make(requestId),
        kind: "user_input",
        status: "pending",
        createdAt: DateTime.makeUnsafe("2026-06-20T10:00:00.000Z"),
        responseCapability: { type: "live", providerSessionId: "s", supportsFeedback: false },
      },
    ],
    turnItems: [{ type: "user_input_request", requestId, questions }],
  } as never);
}

const candidate = (requestId: string, userOnly = false) => ({
  kind: "input" as const,
  requestId: RuntimeRequestId.make(requestId),
  userOnly,
});

describe("resolveRequestCardContent", () => {
  const choice = {
    id: "q1",
    header: "目录",
    question: "用哪个目录？",
    options: [
      { label: "src", description: "源码" },
      { label: "lib", description: "库", value: "lib-dir" },
    ],
  };

  it("offers a click per option for one single-choice question, answering as the composer does", () => {
    const content = resolveRequestCardContent(projectionWith([choice], "r1"), candidate("r1"));
    expect(content?.kind === "input" && content.quickAnswer?.options).toEqual([
      { label: "src", description: "源码", answer: "src" },
      { label: "lib", description: "库", answer: "lib-dir" },
    ]);
  });

  it.each([
    ["several questions", [choice, { ...choice, id: "q2" }], false],
    ["a multi-select question", [{ ...choice, multiSelect: true }], false],
    ["a question without options", [{ ...choice, options: [] }], false],
    [
      "too many options",
      [
        {
          ...choice,
          options: Array.from({ length: 5 }, (_, i) => ({ label: `o${i}`, description: "d" })),
        },
      ],
      false,
    ],
    ["a user-only request", [choice], true],
  ])("leaves %s to its session", (_name, questions, userOnly) => {
    const content = resolveRequestCardContent(
      projectionWith(questions, "r1"),
      candidate("r1", userOnly),
    );
    expect(content?.kind === "input" && content.quickAnswer).toBeNull();
    expect(content?.kind).toBe("input");
  });

  it("is empty while the projection is missing or no longer lists the request", () => {
    expect(resolveRequestCardContent(null, candidate("r1"))).toBeNull();
    expect(
      resolveRequestCardContent(projectionWith([choice], "other"), candidate("r1")),
    ).toBeNull();
  });
});

describe("classifyAnswerRefusal", () => {
  it("calls only a resolved request answered elsewhere", () => {
    expect(classifyAnswerRefusal("Runtime request abc is resolved.", true)).toBe("answered");
  });

  it("calls a cancelled, expired or missing request ended, not answered", () => {
    expect(classifyAnswerRefusal("Runtime request abc is cancelled.", true)).toBe("ended");
    expect(classifyAnswerRefusal("Runtime request abc is expired.", true)).toBe("ended");
    expect(classifyAnswerRefusal("Runtime request abc was not found.", true)).toBe("ended");
  });

  it("calls a request this client's own list dropped ended", () => {
    expect(classifyAnswerRefusal("连接已断开", false)).toBe("ended");
  });

  it("leaves another failure of a still pending request to the card", () => {
    expect(classifyAnswerRefusal("连接已断开", true)).toBe("failed");
  });
});

describe("requestLeftAsAnswered", () => {
  it("says answered for a resolved request and for one the projection has not caught up on", () => {
    expect(requestLeftAsAnswered("resolved")).toBe(true);
    expect(requestLeftAsAnswered("pending")).toBe(true);
  });

  it("stays quiet for a request that was cancelled, expired, or never loaded", () => {
    expect(requestLeftAsAnswered("cancelled")).toBe(false);
    expect(requestLeftAsAnswered("expired")).toBe(false);
    expect(requestLeftAsAnswered(undefined)).toBe(false);
  });
});
