import "~/index.css";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { FleetBoardPage } from "./FleetBoardPage";

const mocks = vi.hoisted(() => {
  const row = (taskStatus: string, attempt: number, extra: Record<string, unknown> = {}) => ({
    environmentId: "env-a",
    repo: "owner/repo",
    issue: 105,
    taskId: "child",
    parentTaskId: "root",
    attempt,
    taskStatus,
    threadId: "thread-1",
    title: "子任务",
    phase: taskStatus === "failed" ? "stuck" : "working",
    reason: "",
    needsYou: false,
    lastProgress: "",
    updatedAt: "2026-11-20T10:00:00.000Z",
    stale: false,
    revision: 1,
    ...extra,
  });
  return {
    row,
    rowKey: "task\nenv-a\nowner/repo\n105\nchild",
    summary: {
      epoch: 0,
      status: "live",
      sourceId: "env-a",
      cursor: 1,
      rows: new Map<string, unknown>(),
      pending: null,
      eventBuffer: [],
      error: null as string | null,
    },
    calls: [] as Array<{
      kind: "stop" | "redispatch";
      input: unknown;
      settle: (result: unknown) => void;
    }>,
  };
});

vi.mock("~/state/fleetSummary", () => ({
  useFleetSummary: () => mocks.summary,
  useFleetSummaryRetry: () => async () => {},
}));

vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironmentIdentities: () => [{ environmentId: "env-a", label: "这台电脑" }],
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "env-a",
        connection: { phase: "connected", error: null },
        serverConfig: null,
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "env-a",
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentsWithScope: () => new Set(["env-a"]),
  useEnvironmentSessionState: () => ({ data: {}, hasError: false, isPending: false }),
  useEnvironmentSessionRetry: () => vi.fn(),
  usePreparedConnection: () => ({ _tag: "None" as const }),
}));

vi.mock("~/state/fleetBoard", () => ({
  ensureFleetBoard: async () => ({ status: "running", detail: null, checkedAt: "" }),
  mintFleetBoardTicket: async () => ({ token: "t", expiresAtEpochMs: 0 }),
  renewFleetBoardTicket: async () => ({ expiresAtEpochMs: 0 }),
}));

vi.mock("~/state/peerLinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/peerLinks")>()),
  useLinkedEnvironments: () => new Map(),
}));

vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useServerConfigs: () => new Map(),
  useThreadShell: () => null,
}));

vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  useClientSettings: (selector: (settings: unknown) => unknown) => selector({}),
}));

vi.mock("~/state/fleetCoordinator", () => ({
  fleetCoordinator: {},
  useFleetCoordinator: () => ({
    status: "live",
    state: { coordinatorId: "env-a", sessionThreadId: null },
    error: null,
  }),
}));

vi.mock("~/state/fleetTaskControl", () => ({
  fleetTaskControl: {
    stop: { label: "stop", permissionAtom: () => ({ granted: true }) },
    redispatch: { label: "redispatch", permissionAtom: () => ({ granted: true }) },
  },
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => true,
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) => (value: { input: unknown }) =>
    new Promise((resolve) => {
      mocks.calls.push({
        kind: command.label === "stop" ? "stop" : "redispatch",
        input: value.input,
        settle: resolve,
      });
    }),
}));

const settleLast = (result: unknown) => {
  const call = mocks.calls.at(-1);
  if (call === undefined) throw new Error("no command was sent");
  call.settle(result);
};

const openDrawer = async (taskStatus: string, attempt: number) => {
  await page.viewport(1280, 800);
  mocks.calls.length = 0;
  mocks.summary.rows = new Map([[mocks.rowKey, mocks.row(taskStatus, attempt)]]);
  const screen = await render(<FleetBoardPage />, { router: "/fleet?tab=tasks" });
  await page.getByRole("button", { name: /子任务/ }).click();
  return { screen, dialog: page.getByRole("dialog", { name: "子任务" }) };
};

it("shows 正在停止 while the stop is in flight, then lets a refused stop be tried again", async () => {
  const { screen, dialog } = await openDrawer("working", 2);
  await using _screen = screen;
  await dialog.getByRole("button", { name: "停止" }).click();
  await expect.element(dialog.getByRole("button", { name: "正在停止" })).toBeDisabled();
  expect(mocks.calls.map((call) => call.input)).toEqual([
    { repo: "owner/repo", issue: 105, taskId: "child", expectedAttempt: 2 },
  ]);

  settleLast({ _tag: "Success", value: { outcome: "refused", reason: "completed" } });
  await expect.element(dialog.getByRole("button", { name: "停止" })).toBeEnabled();
  await expect.element(dialog.getByText("已完成，不能再操作")).toBeVisible();
});

it("leaves 正在停止 and says why when the stop call fails", async () => {
  const { screen, dialog } = await openDrawer("working", 2);
  await using _screen = screen;
  await dialog.getByRole("button", { name: "停止" }).click();
  await expect.element(dialog.getByRole("button", { name: "正在停止" })).toBeDisabled();

  settleLast({ _tag: "Failure", cause: { _tag: "Fail" } });
  await expect.element(dialog.getByRole("button", { name: "停止" })).toBeEnabled();
  await expect.element(dialog.getByText(/^无法停止：/)).toBeVisible();
});

it("keeps 正在停止 after the coordinator accepted the stop, until the row itself changes", async () => {
  const { screen, dialog } = await openDrawer("working", 2);
  await using _screen = screen;
  await dialog.getByRole("button", { name: "停止" }).click();
  settleLast({ _tag: "Success", value: { outcome: "done" } });
  await expect.element(dialog.getByRole("button", { name: "正在停止" })).toBeDisabled();
});

it("redispatches a failed row from the board and returns the button once answered", async () => {
  await page.viewport(1280, 800);
  mocks.calls.length = 0;
  mocks.summary.rows = new Map([[mocks.rowKey, mocks.row("failed", 1)]]);
  await using _screen = await render(<FleetBoardPage />, { router: "/fleet?tab=tasks" });
  await page.getByRole("button", { name: "重派" }).click();
  await expect.element(page.getByRole("button", { name: "正在重派" }).first()).toBeDisabled();

  settleLast({ _tag: "Success", value: { outcome: "refused", reason: "no-machine" } });
  await expect.element(page.getByRole("button", { name: "重派" })).toBeEnabled();
  await expect.element(page.getByText("没有能接手的电脑，等空位")).toBeVisible();
});
