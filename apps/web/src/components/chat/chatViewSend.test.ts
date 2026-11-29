import type { ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId } from "../../composerDraftStore";
import { startFanoutThread } from "./chatViewSend";
import { useComposerSendFailureStore } from "./composerSendFailureStore";

const target = DraftId.make("draft-fanout");
const targetKey = composerTargetKey(target);

beforeEach(() => {
  useComposerSendFailureStore.setState({}, true);
});

function startModel(
  retryKey: string,
  uncertainSubmissions: Map<string, ThreadId>,
  start: Parameters<typeof startFanoutThread>[0]["start"],
) {
  return startFanoutThread({
    retryKey,
    model: retryKey,
    uncertainSubmissions,
    composerDraftTarget: target,
    start,
    openThread: vi.fn(),
  });
}

it("keeps a failed model's retry actions when a concurrent model succeeds", async () => {
  const uncertainSubmissions = new Map<string, ThreadId>();
  const [failed, succeeded] = await Promise.all([
    startModel("model-a", uncertainSubmissions, async () => {
      throw new Error("A 启动失败");
    }),
    startModel("model-b", uncertainSubmissions, async () => AsyncResult.success(undefined)),
  ]);

  expect(failed).toBe(false);
  expect(succeeded).toBe(true);
  const failures = useComposerSendFailureStore.getState()[targetKey] ?? [];
  expect(failures.map((failure) => failure.id)).toEqual(["fanout:model-a"]);
  expect(failures[0]?.actions.map((action) => action.label)).toEqual(["允许重试", "打开会话"]);
});

it("keeps both failures and their independent retry actions when both models fail", async () => {
  const uncertainSubmissions = new Map<string, ThreadId>();
  await Promise.all([
    startModel("model-a", uncertainSubmissions, async () => {
      throw new Error("A 启动失败");
    }),
    startModel("model-b", uncertainSubmissions, async () => {
      throw new Error("B 启动失败");
    }),
  ]);

  const failures = useComposerSendFailureStore.getState()[targetKey] ?? [];
  expect(failures.map((failure) => failure.title)).toEqual([
    "无法启动 model-a",
    "无法启动 model-b",
  ]);
  expect(failures.map((failure) => failure.actions.map((action) => action.label))).toEqual([
    ["允许重试", "打开会话"],
    ["允许重试", "打开会话"],
  ]);
});

it("a successful retry clears only its own failure", async () => {
  const uncertainSubmissions = new Map<string, ThreadId>();
  await Promise.all([
    startModel("model-a", uncertainSubmissions, async () => {
      throw new Error("A 启动失败");
    }),
    startModel("model-b", uncertainSubmissions, async () => {
      throw new Error("B 启动失败");
    }),
  ]);
  uncertainSubmissions.delete("model-a");

  expect(
    await startModel("model-a", uncertainSubmissions, async () => AsyncResult.success(undefined)),
  ).toBe(true);

  expect(
    (useComposerSendFailureStore.getState()[targetKey] ?? []).map((failure) => failure.id),
  ).toEqual(["fanout:model-b"]);
});
