import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { reportComposerSendFailure, useComposerSendFailureStore } from "./composerSendFailureStore";

const state = vi.hoisted(() => ({
  delete: vi.fn(),
  closeSurface: vi.fn(),
  clearDraft: vi.fn(),
  releaseUploads: vi.fn(),
}));

vi.mock("../ChatView", () => ({ default: () => null }));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => ({ title: "侧聊", runtime: null, lineage: { sideChat: true } }),
  useQuietThreadProjection: () => null,
}));
vi.mock("../../state/shell", () => ({ useEnvironmentShellHasSnapshot: () => true }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { delete: "delete", mergeBack: "mergeBack" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "delete" ? state.delete : vi.fn()),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: (selector: (settings: { confirmThreadDelete: boolean }) => unknown) =>
    selector({ confirmThreadDelete: false }),
}));
vi.mock("../../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: state.releaseUploads,
}));
vi.mock("../../composerDraftStore", () => ({
  DraftId: { make: (id: string) => id },
  composerTargetKey: (target: ScopedThreadRef | string) =>
    typeof target === "string" ? target : scopedThreadKey(target),
  useComposerDraftStore: {
    getState: () => ({ clearDraftThread: state.clearDraft }),
  },
}));

import SideChatPane from "./SideChatPane";

const environmentId = EnvironmentId.make("primary");
const parentRef = scopeThreadRef(environmentId, ThreadId.make("parent"));
const threadRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));

function setup() {
  vi.clearAllMocks();
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  useComposerSendFailureStore.setState({}, true);
}

it("clears only the deleted side chat's send failure", async () => {
  setup();
  const other = scopeThreadRef(environmentId, ThreadId.make("other"));
  reportComposerSendFailure(threadRef, { title: "侧聊发送失败", actions: [] });
  reportComposerSendFailure(other, { title: "保留", actions: [] });
  await using _screen = await render(
    <SideChatPane
      parentRef={parentRef}
      threadId={threadRef.threadId}
      parentPanel={{ openToolDiff: vi.fn(), runShellCommand: vi.fn() }}
      onClose={vi.fn()}
    />,
  );

  await userEvent.click(_screen.getByRole("button", { name: "删除侧聊" }));

  const failures = useComposerSendFailureStore.getState();
  expect(failures[scopedThreadKey(threadRef)]).toBeUndefined();
  expect(failures[scopedThreadKey(other)]?.[0]?.title).toBe("保留");
  expect(state.delete).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: threadRef.threadId },
  });
});
