import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { reportComposerSendFailure, useComposerSendFailureStore } from "./composerSendFailureStore";
import { useComposerSendFailureBanner } from "./useComposerSendFailureBanner";

const THREAD = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

function BannerHost() {
  const item = useComposerSendFailureBanner(THREAD);
  return <ComposerBannerStack items={item === null ? [] : [item]} />;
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
  await vi.waitFor(() => expect(useComposerSendFailureStore.getState()).toEqual({}));
});

it("clears the failure once a retry succeeds", async () => {
  useComposerSendFailureStore.setState({}, true);
  reportComposerSendFailure(THREAD, {
    title: "无法开始会话",
    actions: [],
  });
  await using screen = await render(<BannerHost />);
  await expect.element(screen.getByText("无法开始会话")).toBeVisible();

  // A successful retry clears the recorded failure and the banner disappears.
  await act(() => useComposerSendFailureStore.setState({}, true));
  expect(screen.container.querySelector("[role=alert]")).toBeNull();
});
