import {
  CommandId,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2RewindUndoFailureCode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  REWIND_UNDO_PROJECT_DIRECTORY_NOTE,
  canRestoreDraftAfterUndo,
  classifyRewindUndoOutcome,
  formatRewindUndoFailure,
  planRewoundNotice,
  rewindUndoFailureMessage,
} from "./rewindUndo.logic";

const requestId = CommandId.make("rewind-1");
const otherId = CommandId.make("rewind-2");

function undoRecord(overrides: {
  readonly id?: CommandId;
  readonly files?: unknown;
  readonly provider?: unknown;
}) {
  return {
    requestId: overrides.id ?? requestId,
    files: overrides.files ?? { type: "snapshot" },
    provider: overrides.provider ?? { type: "restorable" },
  } as never;
}

describe("planRewoundNotice", () => {
  it("offers undo only for this rewind's own record", () => {
    expect(
      planRewoundNotice({
        supportsUndo: true,
        thread: { rewindUndo: undoRecord({}) },
        requestId,
      }),
    ).toEqual({ kind: "undoable", requestId, doneNote: null });
    expect(
      planRewoundNotice({
        supportsUndo: true,
        thread: { rewindUndo: undoRecord({ id: otherId }) },
        requestId,
      }),
    ).toEqual({ kind: "none" });
    expect(
      planRewoundNotice({ supportsUndo: true, thread: { rewindUndo: null }, requestId }),
    ).toEqual({ kind: "none" });
  });

  it("shows nothing on a server without the undo capability, even if a record exists", () => {
    expect(
      planRewoundNotice({
        supportsUndo: false,
        thread: { rewindUndo: undoRecord({}) },
        requestId,
      }),
    ).toEqual({ kind: "none" });
  });

  it("explains instead of offering undo when the agent cannot put its conversation back", () => {
    expect(
      planRewoundNotice({
        supportsUndo: true,
        thread: { rewindUndo: undoRecord({ provider: { type: "unsupported" } }) },
        requestId,
      }),
    ).toEqual({ kind: "unsupported" });
  });

  it("adds the one-sentence note for a thread in the project directory only", () => {
    const projectDirectory = planRewoundNotice({
      supportsUndo: true,
      thread: {
        rewindUndo: undoRecord({ files: { type: "untouched", reason: "project-directory" } }),
      },
      requestId,
    });
    expect(projectDirectory).toEqual({
      kind: "undoable",
      requestId,
      doneNote: REWIND_UNDO_PROJECT_DIRECTORY_NOTE,
    });
    const conversationOnly = planRewoundNotice({
      supportsUndo: true,
      thread: {
        rewindUndo: undoRecord({ files: { type: "untouched", reason: "conversation-only" } }),
      },
      requestId,
    });
    expect(conversationOnly).toEqual({ kind: "undoable", requestId, doneNote: null });
  });
});

describe("rewind undo failure text", () => {
  it("has a Chinese sentence for every server reason code, with no old terms", () => {
    for (const code of OrchestrationV2RewindUndoFailureCode.literals) {
      const message = rewindUndoFailureMessage(code);
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toMatch(/[A-Za-z]/);
      expect(message).not.toContain("检查点");
    }
  });

  it("follows the code on a rejected command, not the English message", () => {
    const error = new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("undo-1"),
      commandType: "checkpoint.rollback.undo",
      message: "Files changed since the rewind.",
      code: "files-changed-since-rewind",
    });
    const text = formatRewindUndoFailure(error);
    expect(text).toBe(rewindUndoFailureMessage("files-changed-since-rewind"));
    expect(text).toContain("没有动文件");
  });

  it("falls back to a generic sentence when the failure carries no reason", () => {
    expect(formatRewindUndoFailure(undefined)).toBe(rewindUndoFailureMessage("rewind-undo-failed"));
  });
});

describe("classifyRewindUndoOutcome", () => {
  const base = {
    rewindUndo: undoRecord({}),
    rollbackUndoneRequestId: null,
    rollbackUndoInProgressRequestId: null,
    rollbackUndoFailure: null,
  };

  it("waits while the server works and while the record is still kept", () => {
    expect(classifyRewindUndoOutcome(base, requestId)).toEqual({ kind: "pending" });
    expect(
      classifyRewindUndoOutcome({ ...base, rollbackUndoInProgressRequestId: requestId }, requestId),
    ).toEqual({ kind: "pending" });
  });

  it("is done when the thread names this rewind as undone, even from another device", () => {
    expect(
      classifyRewindUndoOutcome(
        { ...base, rewindUndo: null, rollbackUndoneRequestId: requestId },
        requestId,
      ),
    ).toEqual({ kind: "undone" });
  });

  it("reports this rewind's failure code and ignores another rewind's", () => {
    const failure = {
      requestId,
      code: "files-changed-since-rewind" as const,
      message: "x",
    } as never;
    expect(classifyRewindUndoOutcome({ ...base, rollbackUndoFailure: failure }, requestId)).toEqual(
      { kind: "failed", code: "files-changed-since-rewind" },
    );
    // Another rewind's failure is not this one's: its record is the one still waiting.
    expect(
      classifyRewindUndoOutcome(
        { ...base, rewindUndo: undoRecord({ id: otherId }), rollbackUndoFailure: failure },
        otherId,
      ),
    ).toEqual({ kind: "pending" });
  });

  it("calls it unavailable once the record is gone without an undo", () => {
    expect(classifyRewindUndoOutcome({ ...base, rewindUndo: null }, requestId)).toEqual({
      kind: "failed",
      code: "rewind-undo-unavailable",
    });
  });
});

describe("canRestoreDraftAfterUndo", () => {
  it("restores only while the draft is exactly what the rewind left", () => {
    expect(canRestoreDraftAfterUndo({ currentPrompt: "a", promptAfterRewind: "a" })).toBe(true);
    expect(canRestoreDraftAfterUndo({ currentPrompt: "a b", promptAfterRewind: "a" })).toBe(false);
  });
});
