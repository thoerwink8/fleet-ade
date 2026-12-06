import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import { FleetClaim } from "./fleetClaims.ts";
import { FleetSummaryReportInput, phaseFromSessionRun } from "./fleetSummary.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2AppThreadJson,
  OrchestrationV2RecentlyDeleted,
  THREAD_TRASH_RETENTION_MS,
} from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeThread = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
const decodeRecentlyDeleted = Schema.decodeUnknownSync(OrchestrationV2RecentlyDeleted);

describe("WebSocket RPC contracts", () => {
  it("keeps recoverable thread deletion at seven days", () => {
    expect(THREAD_TRASH_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1_000);
  });

  it("decodes legacy fleet payloads without added fields", () => {
    const claim = {
      fleetId: "fleet-1",
      repo: "example/one",
      issue: 7,
      taskId: "root",
      holder: "session-a",
      attempt: 1,
      fencing: "1",
      leaseUntil: "2999-01-01T00:00:00.000Z",
    };
    const report = {
      type: "upsert-task",
      repo: "example/one",
      issue: 7,
      taskId: "root",
      threadId: "thread-root",
      title: "Root",
      sessionRun: "running",
      reason: "working",
      needsYou: false,
      lastProgress: "building",
    };
    const claimDecode = Schema.decodeUnknownSync(FleetClaim);
    const reportDecode = Schema.decodeUnknownSync(FleetSummaryReportInput);
    expect(claimDecode(claim)).toEqual(claim);
    expect(reportDecode(report)).toEqual(report);
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.resume",
          commandId: "resume-1",
          threadId: "thread-1",
          requestId: "rollback-1",
        }),
      ),
    ).toBe(true);
    for (const command of [
      {
        type: "thread.stop-and-rollback",
        commandId: "stop-rewind-1",
        threadId: "thread-1",
        turnCount: 0,
      },
      {
        type: "thread.pending-rollback.cancel",
        commandId: "cancel-rewind-1",
        threadId: "thread-1",
      },
      { type: "thread.stop", commandId: "stop-1", threadId: "thread-1" },
      { type: "thread.restore", commandId: "restore-1", threadId: "thread-1" },
      { type: "thread.purge", commandId: "purge-1", threadId: "thread-1" },
      {
        type: "thread.batch",
        commandId: "batch-restore-1",
        operation: "restore",
        threadIds: ["thread-1"],
      },
      {
        type: "thread.batch",
        commandId: "batch-purge-1",
        operation: "purge",
        threadIds: ["thread-1"],
      },
    ]) {
      expect(Exit.isSuccess(decode(command))).toBe(true);
    }
  });

  it("decodes threads and capabilities written before stop-and-rewind", () => {
    const thread = decodeThread({
      createdBy: "user",
      creationSource: "web",
      id: "thread-1",
      projectId: "project-1",
      title: "Legacy",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
      forkedFrom: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
      rollbackRequestId: "rollback-1",
      rollbackFailure: { requestId: "rollback-1", message: "The provider could not roll back." },
    });
    expect(thread.pendingRollback).toBeUndefined();
    expect(thread.rollbackCompletedRequestId).toBeUndefined();
    expect(thread.rollbackInProgressRequestId).toBeUndefined();
    expect(thread.rollbackCancelledRequestId).toBeUndefined();
    expect(thread.rollbackFailure?.code).toBeUndefined();
    // Codes written before stop-and-rewind still decode beside the new ones.
    for (const code of ["git-index-locked", "rollback-failed", "target-invalid"]) {
      expect(
        decodeThread({
          ...JSON.parse(JSON.stringify(thread)),
          rollbackFailure: { requestId: "rollback-1", message: "failed", code },
        }).rollbackFailure?.code,
      ).toBe(code);
    }
    const capabilities = decodeCapabilities({
      repositoryIdentity: true,
      threadStop: true,
    });
    expect(capabilities.threadStopAndRollback).toBeUndefined();
    expect(capabilities.threadTrash).toBeUndefined();
    expect(capabilities.threadRollbackMarkers).toBeUndefined();
    const marked = decodeThread({
      ...JSON.parse(JSON.stringify(thread)),
      rollbackInProgressRequestId: "rollback-2",
      rollbackCancelledRequestId: null,
    });
    expect(marked.rollbackInProgressRequestId).toBe("rollback-2");
    expect(marked.rollbackCancelledRequestId).toBeNull();
    // Threads written before undo carry none of its fields.
    expect(thread.rewindUndo).toBeUndefined();
    expect(capabilities.threadRewindUndo).toBeUndefined();
    const undoable = decodeThread({
      ...JSON.parse(JSON.stringify(thread)),
      rewindUndo: {
        requestId: "rollback-3",
        expiresAt: "2026-01-01T00:01:00.000Z",
        targetOrdinal: 1,
        scope: { id: "scope-1", cwd: "/work" },
        files: { type: "snapshot", ref: "refs/t3/undo", restoredFrom: "refs/t3/checkpoint" },
        provider: { type: "restorable", retainedNativeThreadId: "copy-1" },
        runs: [{ runId: "run-2", status: "completed", completedAt: "2026-01-01T00:00:30.000Z" }],
        nodes: [],
        staleCheckpoints: [{ id: "checkpoint-2", ref: "refs/t3/checkpoint-2" }],
        providerThreadBefore: {
          id: "provider-thread-1",
          driver: "claudeAgent",
          providerInstanceId: "claude",
          providerSessionId: "session-1",
          appThreadId: "thread-1",
          ownerNodeId: null,
          nativeThreadRef: { driver: "claudeAgent", nativeId: "native-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:30.000Z",
        },
      },
      rollbackUndoFailure: {
        requestId: "rollback-3",
        code: "files-changed-since-rewind",
        message: "Files changed.",
      },
    });
    expect(undoable.rewindUndo?.provider).toEqual({
      type: "restorable",
      retainedNativeThreadId: "copy-1",
    });
    expect(undoable.rewindUndo?.runs[0]?.completedAt?.epochMilliseconds).toBe(
      Date.parse("2026-01-01T00:00:30.000Z"),
    );
    expect(undoable.rollbackUndoFailure?.code).toBe("files-changed-since-rewind");
  });

  it("registers the recently deleted read RPC", () => {
    const request = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.getRecentlyDeleted);
    expect(request).toBeDefined();
  });

  it("decodes recently deleted responses before and after totals", () => {
    const response = {
      snapshotSequence: 1,
      now: DateTime.makeUnsafe("2026-11-25T00:00:00.000Z"),
      items: [],
    };
    expect(decodeRecentlyDeleted(response).totals).toBeUndefined();
    expect(
      decodeRecentlyDeleted({
        ...response,
        totals: { count: 2, attachmentBytes: null, worktreeBytes: null },
      }).totals,
    ).toEqual({ count: 2, attachmentBytes: null, worktreeBytes: null });
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("maps idle and terminal session runs to done", () => {
    for (const run of [
      "idle",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ] as const) {
      expect(phaseFromSessionRun(run)).toBe("done");
    }
    expect(phaseFromSessionRun("waiting")).toBe("stuck");
    expect(phaseFromSessionRun("running")).toBe("working");
  });
});
