import { beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
import { useComposerSendFailureStore } from "./composerSendFailureStore";
import { reportBackgroundDraftSendFailure } from "./useComposerSend";

beforeEach(() => {
  useComposerSendFailureStore.setState({}, true);
});

it("records a background draft failure with its working open-draft action", () => {
  const draftId = DraftId.make("draft-background");
  const openDraft = vi.fn();
  reportBackgroundDraftSendFailure({
    composerDraftTarget: draftId,
    title: "无法开始会话",
    description: "网络连接失败",
    openDraft,
  });

  const failures = useComposerSendFailureStore.getState()[draftId];
  expect(failures).toHaveLength(1);
  expect(failures?.[0]).toMatchObject({
    title: "无法开始会话",
    description: "网络连接失败",
  });
  failures?.[0]?.actions[0]?.run();
  expect(openDraft).toHaveBeenCalledOnce();
});
