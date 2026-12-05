import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { primaryServerKeybindingsAtom } from "../state/server";
import { CommandPalette } from "./CommandPalette";

const environmentId = EnvironmentId.make("local");
const state = vi.hoisted(() => ({
  permission: {},
  supported: true,
  permitted: true,
  thread: null as unknown,
  projects: [] as ReadonlyArray<{ readonly id: string }>,
  move: vi.fn(async () => ({ _tag: "Success", value: {} })),
  confirm: vi.fn(async (_message: string, _options?: unknown) => true),
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom
      ? DEFAULT_RESOLVED_KEYBINDINGS
      : atom === state.permission
        ? state.permitted
        : [],
}));
vi.mock("../state/projects", async (original) => {
  const real = await original<typeof import("../state/projects")>();
  return {
    ...real,
    projectEnvironment: {
      ...real.projectEnvironment,
      moveThread: { permissionAtom: () => state.permission },
    },
  };
});
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "grove", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
    startScratchThread: async () => undefined,
  }),
}));
vi.mock("../hooks/useNewProject", () => ({ useNewProject: () => async () => undefined }));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: state.thread,
    defaultProjectRef: null,
    handleNewThread: async () => undefined,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => state.move }));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("../localApi", async (original) => ({
  ...(await original<typeof import("../localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => state.projects,
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () =>
    new Map([
      [environmentId, { environment: { capabilities: { threadProjectMoves: state.supported } } }],
    ]),
  readProject: ({ projectId }: { projectId: string }) =>
    state.projects.find((project) => project.id === projectId) ?? null,
  readThreadShell: () => state.thread,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("./ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

const project = (
  id: string,
  title: string,
  extra: Partial<Project> & { canonicalKey?: string } = {},
): Project => ({
  id: ProjectId.make(id),
  environmentId,
  title,
  workspaceRoot: `/work/${id}`,
  repositoryIdentity: extra.canonicalKey
    ? {
        canonicalKey: extra.canonicalKey,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: extra.canonicalKey },
      }
    : null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
  ...extra,
});

function setup(thread: Partial<Parameters<typeof makeThreadFixture>[0]> = {}) {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  state.supported = true;
  state.permitted = true;
  state.move.mockClear();
  state.confirm.mockClear();
  state.projects = [
    project("current", "Current", { canonicalKey: "github.com/o/a" }),
    project("sibling", "Sibling", { canonicalKey: "github.com/o/a" }),
    project("other", "Other", { canonicalKey: "github.com/o/b" }),
    project("old", "Old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
  ];
  state.thread = makeThreadFixture({
    environmentId,
    id: ThreadId.make("moving"),
    projectId: ProjectId.make("current"),
    title: "Moving thread",
    ...thread,
  } satisfies Partial<Thread>);
}

async function openMoveTargets() {
  openCommandPalette({ query: "挪到其他项目" });
  const entry = page.getByRole("option", { name: /挪到其他项目/ });
  await expect.element(entry).toBeVisible();
  await userEvent.click(entry);
}

describe("move thread from the command palette", () => {
  it("lists only the other live projects and moves the open thread to the chosen one", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await openMoveTargets();

    await expect.element(page.getByRole("option", { name: /Sibling/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Other/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Current/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /Old/ })).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("option", { name: /Sibling/ }));

    expect(state.move).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        threadId: "moving",
        projectId: "sibling",
        expectedProjectId: "current",
        expectedWorktreePath: null,
      },
    });
    expect(state.confirm).not.toHaveBeenCalled();
  });

  it("asks before a worktree leaves its repository and moves nothing when declined", async () => {
    setup({ worktreePath: "/work/current-wt", branch: "feature" });
    state.confirm.mockResolvedValueOnce(false);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await openMoveTargets();
    await userEvent.click(page.getByRole("option", { name: /Other/ }));

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.confirm.mock.calls[0]?.[0]).toContain("工作树和分支会解绑");
    expect(state.confirm.mock.calls[0]?.[0]).toContain("磁盘上的文件不会删除");
    expect(state.move).not.toHaveBeenCalled();
  });

  it("keeps the entry disabled with a reason while the thread runs", async () => {
    setup({ runtime: { status: "running", activeRunId: null } as never });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "挪到其他项目" });
    const entry = page.getByText("挪到其他项目…");
    await expect.element(entry).toBeVisible();
    await expect.element(page.getByText("运行中，请先停止")).toBeVisible();
    await expect.element(entry).toBeDisabled();
  });

  it.each(["supported", "permitted"] as const)(
    "hides the entry when the %s flag is off",
    async (flag) => {
      setup();
      state[flag] = false;
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      openCommandPalette({ query: "挪到其他项目" });

      await expect
        .element(page.getByPlaceholder("搜索命令、项目和会话…"))
        .toHaveValue("挪到其他项目");
      await expect.element(page.getByText("挪到其他项目…")).not.toBeInTheDocument();
    },
  );
});
