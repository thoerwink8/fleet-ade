import {
  EnvironmentId,
  ThreadId,
  type ChildSummaryDetail,
  type ChildSummaryListItem,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  detail: null as ChildSummaryDetail | null,
  detailAtomCalls: [] as boolean[],
  shellStatus: "running" as string | null,
  canOperate: true,
  commandCalls: [] as Array<{
    input: { dispatchMode?: string; message: { text: string; senderThreadId?: string } };
  }>,
}));

vi.mock(import("../../state/entities"), () => ({
  useThreadShell: (() =>
    state.shellStatus === null
      ? null
      : {
          runtimeMode: "full-access",
          interactionMode: "default",
          runtime: { status: state.shellStatus },
        }) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.canOperate) as never,
}));

vi.mock(import("../../state/query"), () => ({
  useEnvironmentQuery: ((atom: unknown) => {
    state.detailAtomCalls.push(atom !== null);
    return {
      data: atom === null ? null : state.detail,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: atom !== null,
      refresh: () => {},
    };
  }) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => {
    return (target: { input: never }) => {
      state.commandCalls.push(target);
      return Promise.resolve(AsyncResult.success(undefined));
    };
  }) as never,
}));

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ChildActivityList } from "./ChildActivityPanel";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("parent");

let revision = 0;
function child(
  patch: Partial<ChildSummaryListItem> &
    Pick<ChildSummaryListItem, "threadId" | "phase" | "updatedAt">,
): ChildSummaryListItem {
  revision += 1;
  return {
    parentThreadId: threadId,
    revision,
    reason: "",
    conclusion: null,
    needsYou: false,
    activity: "正在改文件",
    goalSummary: "把子会话栏做出来",
    grandchildCount: 0,
    grandchildNote: null,
    createdAtMs: 1,
    ...patch,
  };
}

function detail(item: ChildSummaryListItem): ChildSummaryDetail {
  return {
    ...item,
    goal: "在右栏里做子会话动态，含三种状态和悬停预览",
    avoid: "不做详情页",
    files: [
      { path: "apps/web/src/components/chat/ChildActivityPanel.tsx", additions: 240, deletions: 0 },
      { path: "packages/client-runtime/src/state/orchestration.ts", additions: 30, deletions: 2 },
    ],
    latestCommand: "vp test run src/components/chat/childActivity.logic.test.ts\n  pass",
    branch: "fix/113-child-activity",
    commit: null,
    prNumber: 447,
    outlook: null,
    handback: null,
  };
}

function setup(patch?: {
  readonly detail?: ChildSummaryDetail | null;
  readonly shellStatus?: string | null;
  readonly canOperate?: boolean;
}) {
  state.detailAtomCalls = [];
  state.commandCalls = [];
  state.detail = patch?.detail ?? null;
  state.shellStatus = patch?.shellStatus ?? "running";
  state.canOperate = patch?.canOperate ?? true;
}

function List(props: {
  readonly items: ReadonlyArray<ChildSummaryListItem>;
  readonly width?: number;
}) {
  return (
    <ToastProvider timeout={0}>
      <div style={{ width: props.width ?? 320 }}>
        <ChildActivityList environmentId={environmentId} threadId={threadId} items={props.items} />
      </div>
    </ToastProvider>
  );
}

it("renders stuck, running, and done rows with the reason and one needs-you count", async () => {
  setup();
  const items = [
    child({
      threadId: ThreadId.make("stuck"),
      title: "写测试",
      phase: "卡住",
      updatedAt: "2026-11-29T03:00:00Z",
      reason: "等你批准",
      needsYou: true,
      activity: "等审批",
    }),
    child({
      threadId: ThreadId.make("running"),
      title: "做右栏",
      phase: "在做",
      updatedAt: "2026-11-29T04:00:00Z",
    }),
    child({
      threadId: ThreadId.make("done"),
      title: "收尾",
      phase: "做完",
      updatedAt: "2026-11-29T02:00:00Z",
    }),
  ];
  await using screen = await render(<List items={items} />);
  const rows = screen.container.querySelectorAll("ul[aria-label='子会话动态'] > li");
  expect(rows.length).toBe(3);
  const first = rows[0]!;
  expect(first.textContent).toContain("写测试");
  expect(first.textContent).toContain("卡住");
  expect(first.textContent).toContain("等审批");
  expect(screen.container.textContent).toContain("要你看 1");
  expect(screen.container.textContent).toContain("子会话动态 3");
  const firstRect = first.getBoundingClientRect();
  const containerRect = screen.container
    .querySelector("[data-child-activity]")!
    .getBoundingClientRect();
  expect(firstRect.height).toBeGreaterThanOrEqual(52);
  expect(firstRect.width).toBeLessThanOrEqual(containerRect.width);
});

it("opens the detail query only while the preview is open and closes it on leave", async () => {
  const items = [
    child({
      threadId: ThreadId.make("previewed"),
      title: "做右栏",
      phase: "在做",
      updatedAt: "2026-11-29T04:00:00Z",
    }),
  ];
  setup({ detail: detail(items[0]!) });
  await using screen = await render(<List items={items} />);
  expect(state.detailAtomCalls).not.toContain(true);
  const row = screen.getByRole("button", { name: /做右栏/ });
  await row.click();
  await expect.element(page.getByText("在右栏里做子会话动态，含三种状态和悬停预览")).toBeVisible();
  await expect.element(page.getByText("#447")).toBeVisible();
  await expect.element(page.getByText("fix/113-child-activity")).toBeVisible();
  await expect
    .element(page.getByText("vp test run src/components/chat/childActivity.logic.test.ts"))
    .toBeVisible();
  expect(state.detailAtomCalls).toContain(true);
  const preview = document.querySelector("[data-child-preview]") as HTMLElement;
  const rect = preview.getBoundingClientRect();
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  expect(rect.width).toBeGreaterThan(200);
  const input = document.querySelector("[data-child-preview] input") as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, "换成先改逻辑层");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  (input.form as HTMLFormElement).requestSubmit();
  await expect.poll(() => state.commandCalls.length).toBe(1);
  expect(state.commandCalls[0]!.input.dispatchMode).toBe("steer");
  expect(state.commandCalls[0]!.input.message.text).toBe("换成先改逻辑层");
  expect(state.commandCalls[0]!.input.message.senderThreadId).toBe("parent");
});

it("shows an empty section, and explains a stopped or write-blocked child on the correction field", async () => {
  setup();
  await using _empty = await render(<List items={[]} />);
  await expect.element(page.getByText("还没有派出的子会话")).toBeVisible();

  setup({ shellStatus: "interrupted", detail: null });
  await using screen = await render(
    <List
      items={[
        child({
          threadId: ThreadId.make("stopped"),
          title: "收过尾",
          phase: "做完",
          updatedAt: "2026-11-29T04:00:00Z",
        }),
      ]}
    />,
  );
  await screen.getByRole("button", { name: /收过尾/ }).click();
  await expect.element(page.getByText("这条已经停了")).toBeVisible();
  const stoppedInput = document.querySelector("input") as HTMLInputElement;
  expect(stoppedInput.disabled).toBe(true);
});
