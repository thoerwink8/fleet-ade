import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { reportComposerSendFailure, useComposerSendFailureStore } from "./composerSendFailureStore";
import { startFanoutThread } from "./chatViewSend";
import { useComposerSendFailureBanners } from "./useComposerSendFailureBanner";

const THREAD = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

function BannerHost() {
  const items = useComposerSendFailureBanners(THREAD);
  return <ComposerBannerStack items={items} />;
}

it("shows a send failure above the composer, runs its action, and dismisses", async () => {
  useComposerSendFailureStore.setState({}, true);
  const onRetry = vi.fn();
  reportComposerSendFailure(THREAD, {
    title: "无法启动 codex",
    description: "网络连接失败",
    actions: [{ id: "retry", label: "允许重试", run: onRetry }],
  });

  await using screen = await render(<BannerHost />);

  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(screen.getByText("无法启动 codex")).toBeVisible();

  await screen.getByRole("button", { name: "允许重试" }).click();
  expect(onRetry).toHaveBeenCalledOnce();

  await screen.getByRole("button", { name: "关闭错误" }).click();
  expect(useComposerSendFailureStore.getState()).toEqual({});
});

it("clears the failure through the real fanout retry success path", async () => {
  useComposerSendFailureStore.setState({}, true);
  const base = {
    retryKey: "retry-1",
    model: "codex",
    uncertainSubmissions: new Map<string, ThreadId>(),
    composerDraftTarget: THREAD,
    openThread: vi.fn(),
  };
  await startFanoutThread({
    ...base,
    start: async () => {
      throw new Error("启动失败");
    },
  });
  await using screen = await render(<BannerHost />);
  await expect.element(screen.getByText("无法启动 codex")).toBeVisible();
  base.uncertainSubmissions.clear();

  await act(() =>
    startFanoutThread({ ...base, start: async () => AsyncResult.success(undefined) }),
  );

  expect(useComposerSendFailureStore.getState()).toEqual({});
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});
