import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useComposerSendFailureStore } from "./composerSendFailureStore";
import { reportFailedDraftRecovery } from "./useMultipleModelSend";

const draftId = DraftId.make("draft-recovery");

beforeEach(() => {
  useComposerSendFailureStore.setState({}, true);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(
    scopeProjectRef(EnvironmentId.make("env-1"), ProjectId.make("project-1")),
    draftId,
  );
  drafts.setPrompt(draftId, "较新的草稿");
});

it("keeps the restore action after a repeated recovery failure", () => {
  const restoreFailedDraft = vi.fn();
  reportFailedDraftRecovery({
    composerDraftTarget: draftId,
    draftId,
    sendInFlight: () => false,
    restoreFailedDraft,
    openDraft: vi.fn(),
  });
  const first = useComposerSendFailureStore.getState()[draftId]?.[0];
  first?.actions[0]?.run();

  const second = useComposerSendFailureStore.getState()[draftId]?.[0];
  expect(second?.description).toBe("请回到原来的草稿，先发送或清空当前提示词，再进行恢复。");
  expect(second?.actions[0]?.label).toBe("恢复提示词");
  second?.actions[0]?.run();

  const third = useComposerSendFailureStore.getState()[draftId]?.[0];
  expect(third?.description).toBe(second?.description);
  expect(third?.actions[0]?.label).toBe("恢复提示词");
  expect(third?.actions[0]?.run).toBe(second?.actions[0]?.run);
  expect(useComposerSendFailureStore.getState()[draftId]).toHaveLength(1);
  expect(restoreFailedDraft).not.toHaveBeenCalled();
});
