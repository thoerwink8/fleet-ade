import {
  AuthOrchestrationOperateScope,
  BotHeldActionId,
  BotId,
  clientRpcRequiredScopes,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2BotHeldAction,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  HELD_ACTION_PERMISSION_INPUT,
  heldActionResolveCommand,
  pendingHeldActions,
} from "./botHeldActions.ts";
import { presentThreadShell } from "./models.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";

const environmentId = EnvironmentId.make("environment-v2");

const held = (id: string): OrchestrationV2BotHeldAction => ({
  id: BotHeldActionId.make(id),
  botId: BotId.make("bot:one"),
  threadId: ThreadId.make("thread:origin"),
  category: "delete",
  ruleId: "recursive-delete",
  summary: "Recursive delete: rm -rf dist",
  action: { kind: "shell", command: "rm -rf dist" },
  fingerprint: `fingerprint:${id}`,
  status: "pending",
  createdAt: v2Now,
  resolvedAt: null,
  consumedAt: null,
  expiredAt: null,
  updatedAt: v2Now,
});

describe("held actions on the bot's thread row", () => {
  it("rides the shell push: shown while pending, gone once the server stops sending it", () => {
    const withCard = {
      ...v2ThreadShell,
      commander: true,
      heldActions: [held("held:1"), held("held:2")],
    };
    const pushed = applyShellStreamEvent(v2ShellSnapshot, {
      kind: "thread.updated",
      location: "active",
      sequence: v2ShellSnapshot.snapshotSequence + 1,
      thread: withCard,
    });
    const shown = presentThreadShell(environmentId, pushed.threads[0]!);
    expect(pendingHeldActions(shown).map((card) => card.id)).toEqual(["held:1", "held:2"]);
    expect(pendingHeldActions(shown)[0]).toEqual({
      id: "held:1",
      threadId: "thread:origin",
      category: "delete",
      summary: "Recursive delete: rm -rf dist",
      action: { kind: "shell", command: "rm -rf dist" },
      createdAt: "2026-06-20T00:00:00.000Z",
    });
    // The thread waits for a maintainer, so every "等你处理" reader sees it.
    expect(shown.hasPendingApprovals).toBe(true);

    const answered = applyShellStreamEvent(pushed, {
      kind: "thread.updated",
      location: "active",
      sequence: pushed.snapshotSequence + 1,
      thread: { ...withCard, heldActions: [held("held:2")] },
    });
    expect(
      pendingHeldActions(presentThreadShell(environmentId, answered.threads[0]!)).map(
        (card) => card.id,
      ),
    ).toEqual(["held:2"]);

    const cleared = applyShellStreamEvent(answered, {
      kind: "thread.updated",
      location: "active",
      sequence: answered.snapshotSequence + 1,
      thread: { ...withCard, heldActions: undefined },
    });
    const gone = presentThreadShell(environmentId, cleared.threads[0]!);
    expect(pendingHeldActions(gone)).toEqual([]);
    expect(gone.hasPendingApprovals).toBe(false);
  });

  it("leaves a thread with no held actions as it was", () => {
    const plain = presentThreadShell(environmentId, v2ThreadShell);
    expect(plain.hasPendingApprovals).toBe(false);
    expect("heldActions" in plain).toBe(false);
    expect(pendingHeldActions(plain)).toEqual([]);
    expect(pendingHeldActions(null)).toEqual([]);
  });
});

describe("answering a held action", () => {
  it("sends the answer to the thread the bot tried it from, with one id per record and answer", () => {
    const card = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      heldActions: [held("held:1")],
    }).heldActions![0]!;
    const approve = heldActionResolveCommand(card, "approve");
    expect(approve).toEqual({
      type: "bot.held-action.resolve",
      commandId: "web:bot-held-action:held:1:approve",
      threadId: "thread:origin",
      heldActionId: "held:1",
      resolution: "approve",
    });
    expect(heldActionResolveCommand(card, "approve").commandId).toBe(approve.commandId);
    expect(heldActionResolveCommand(card, "decline").commandId).not.toBe(approve.commandId);
  });

  it("asks the same permission the server enforces, before any card exists", () => {
    expect(
      clientRpcRequiredScopes(
        ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        HELD_ACTION_PERMISSION_INPUT,
      ),
    ).toEqual([AuthOrchestrationOperateScope]);
  });
});
