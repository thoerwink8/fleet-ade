import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  navigate: vi.fn(),
  tasks: [] as unknown[],
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.toggle) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: state.tasks }, error: null })) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadDetailsScheduled } from "./ThreadDetailsScheduled";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  nextRunAt: "2026-11-28T08:05:00.000Z",
  lastRunStatus: "never",
} as ScheduledTask;

async function setup(tasks: ReadonlyArray<ScheduledTask> = [task]) {
  state.allowed = true;
  state.tasks = [...tasks];
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.navigate.mockReset();

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderGroup(width = 390) {
    await act(
      async () =>
        await screen.rerender(
          <div style={{ width }}>
            <ThreadDetailsScheduled environmentId={environmentId} threadId={threadId} />
          </div>,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return {
    renderGroup,
    byLabel,
    container,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

it("shows the 定时 group inside a 390px column with its title, next run and switch, and no run-now or gear", async () => {
  await using fixture = await setup();
  const { renderGroup, byLabel, container } = fixture;
  await renderGroup(390);
  const section = container.querySelector<HTMLElement>("[data-thread-details-scheduled]")!;
  expect(section.querySelector("#thread-details-scheduled-heading")?.textContent).toBe("定时");
  const row = byLabel("Daily review");
  expect(row.textContent).toContain("下一次");
  const box = section.getBoundingClientRect();
  expect(box.width).toBeGreaterThan(0);
  expect(box.right).toBeLessThanOrEqual(390);
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  expect(byLabel("暂停 Daily review")).not.toBeNull();
  expect(container.querySelector("[aria-label^='立即运行']")).toBeNull();
  expect(container.querySelector("[aria-label='管理定时任务']")).toBeNull();
});

it("writes 已暂停 for a paused task and offers to resume it", async () => {
  await using fixture = await setup([{ ...task, enabled: false }]);
  await fixture.renderGroup();
  expect(fixture.byLabel("Daily review").textContent).toContain("已暂停");
  expect(fixture.byLabel("恢复 Daily review")).not.toBeNull();
});

it("shows nothing when this session has no scheduled task", async () => {
  await using fixture = await setup([{ ...task, threadId: ThreadId.make("other") }]);
  await fixture.renderGroup();
  expect(fixture.container.querySelector("[data-thread-details-scheduled]")).toBeNull();
});

it("opens the task's editor from its row, but not from the switch", async () => {
  await using fixture = await setup();
  const { renderGroup, byLabel } = fixture;
  await renderGroup();
  await act(async () => byLabel("暂停 Daily review").click());
  expect(state.navigate).not.toHaveBeenCalled();
  await act(async () => byLabel("Daily review").click());
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/settings/scheduled-tasks",
    search: { environmentId, taskId: task.id },
  });
});

it("leaves the switch unusable without task permission", async () => {
  await using fixture = await setup();
  const { renderGroup, byLabel } = fixture;
  state.allowed = false;
  await renderGroup();
  expect(
    byLabel("暂停 Daily review").matches("[disabled], [aria-disabled='true'], [data-disabled]"),
  ).toBe(true);
  await act(async () => byLabel("暂停 Daily review").click());
  expect(state.toggle).not.toHaveBeenCalled();
});

it("rejects a retained toggle after task permission is revoked", async () => {
  await using fixture = await setup();
  const { renderGroup, byLabel } = fixture;
  await renderGroup();
  state.allowed = false;
  await act(async () => byLabel("暂停 Daily review").click());
  expect(state.toggle).not.toHaveBeenCalled();

  state.allowed = true;
  await act(async () => byLabel("暂停 Daily review").click());
  expect(state.toggle).toHaveBeenCalledOnce();
});
