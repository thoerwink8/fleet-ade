import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";

const mocks = vi.hoisted(() => ({ thread: {} as Record<string, unknown> }));

vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { stateAtom: () => "thread-atom" },
}));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: () => ({ data: Option.some({ thread: mocks.thread }) }),
    subscribe: () => () => {},
  },
}));

const { showRewoundNotice, REWIND_UNDO_KIND } = await import("./rewindUndo");

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const requestId = CommandId.make("rewind-1");

function show(undoRollback: Parameters<typeof showRewoundNotice>[0]["undoRollback"]) {
  showRewoundNotice({
    environmentId,
    threadRef: scopeThreadRef(environmentId, threadId),
    threadId,
    requestId,
    supportsUndo: true,
    draft: {
      target: scopeThreadRef(environmentId, threadId),
      promptBefore: "",
      promptAfter: "",
      addedImageIds: [],
      addedFileIds: [],
    },
    undoRollback,
  });
}

it("offers 撤销 after a rewind and sends the undo for that rewind", async () => {
  mocks.thread = {
    rewindUndo: { requestId, files: { type: "snapshot" }, provider: { type: "restorable" } },
    rollbackUndoneRequestId: requestId,
  };
  const undoRollback = vi.fn(async () => AsyncResult.success(undefined));
  await using _screen = await render(<ToastProvider />);
  show(undoRollback);

  await expect.element(page.getByText("已回退", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "撤销" }).click();

  await expect.element(page.getByText("已撤销回退", { exact: true })).toBeVisible();
  expect(undoRollback).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId, requestId },
  });
  expect(REWIND_UNDO_KIND).toBe("rewind");
});

it("says the agent cannot undo and shows no 撤销 button", async () => {
  mocks.thread = {
    rewindUndo: { requestId, files: { type: "untouched" }, provider: { type: "unsupported" } },
  };
  const undoRollback = vi.fn(async () => AsyncResult.success(undefined));
  await using _screen = await render(<ToastProvider />);
  show(undoRollback);

  await expect.element(page.getByText("已回退。这个智能体不支持撤销回退。")).toBeVisible();
  expect(page.getByRole("button", { name: "撤销" }).elements()).toHaveLength(0);
  expect(undoRollback).not.toHaveBeenCalled();
});
