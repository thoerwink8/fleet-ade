import "~/index.css";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ScopedSettingsPatch } from "./scopedSettings";

const envId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.6",
        name: "GPT 5.6",
        isCustom: false,
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "推理深度",
              type: "select",
              options: [
                { id: "low", label: "低" },
                { id: "medium", label: "中" },
                { id: "high", label: "高" },
              ],
            },
          ],
        },
      },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: "claude-opus-4-8",
        name: "Claude Opus 4.8",
        isCustom: false,
        isDefault: true,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

const state = vi.hoisted(() => ({
  scopeKind: "environment" as "environment" | "project",
  rawSettings: {} as Record<string, unknown>,
  providers: [] as ReadonlyArray<ServerProvider>,
  secondComputer: false,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => Promise<boolean>>(),
  clearOverrides: vi.fn<(keys: readonly string[]) => void>(),
  clearAssistRow: vi.fn<(step: string) => void>(),
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => envId,
  usePrimaryEnvironment: (() => ({
    environmentId: envId,
    label: "本机",
    connection: { phase: "connected" },
    serverConfig: {
      settings: state.rawSettings,
      environment: { platform: "linux", capabilities: {} },
    },
  })) as never,
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: envId,
        label: "本机",
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        connection: { phase: "connected" },
        serverConfig: {
          settings: state.rawSettings,
          environment: { platform: "linux", capabilities: {} },
        },
      },
      ...(state.secondComputer
        ? [
            {
              environmentId: EnvironmentId.make("env-2"),
              label: "另一台",
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "remote:box" } },
              connection: { phase: "connected" },
              serverConfig: null,
            },
          ]
        : []),
    ],
    isReady: true,
  })) as never,
  useEnvironmentProviders: () => new Map([[envId, state.providers]]),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([envId]),
}));

function buildTargets() {
  const serverSettings = state.rawSettings as unknown as ServerSettings;
  const resolved =
    state.scopeKind === "project"
      ? resolveProjectSettings(serverSettings, projectId)
      : resolveProjectSettings(serverSettings, null);
  return {
    resolved,
    target: {
      environmentId: envId,
      label: "本机",
      projectId: state.scopeKind === "project" ? projectId : null,
      settings: resolved.settings,
      sources: resolved.sources,
    },
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useOptionalSettingsScope: (() => {
    const { target } = buildTargets();
    const envEntry = {
      environmentId: envId,
      label: "本机",
      connection: { phase: "connected" },
      serverConfig: {
        settings: state.rawSettings,
        environment: { platform: "linux", capabilities: {} },
      },
    };
    return {
      scope: {
        kind: state.scopeKind,
        environmentIds: [envId],
        members: [],
      },
      groups: [],
      search: {},
      environments: [envEntry],
      connectedEnvironments: [envEntry],
      environment: envEntry,
      targets: [target],
      target,
      singleEnvironment: false,
      deviceOnly: false,
      selectScope: vi.fn(),
    };
  }) as never,
  useSettingsScope: (() => {
    const { target } = buildTargets();
    const envEntry = {
      environmentId: envId,
      label: "本机",
      connection: { phase: "connected" },
      serverConfig: {
        settings: state.rawSettings,
        environment: { platform: "linux", capabilities: {} },
      },
    };
    return {
      scope: {
        kind: state.scopeKind,
        environmentIds: [envId],
        members: [],
      },
      groups: [],
      search: {},
      environments: [envEntry],
      connectedEnvironments: [envEntry],
      environment: envEntry,
      targets: [target],
      target,
      singleEnvironment: false,
      deviceOnly: false,
      selectScope: vi.fn(),
    };
  }) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    buildTargets().resolved.settings as unknown as UnifiedSettings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingSource: ((keys: readonly string[]) => {
    const { target } = buildTargets();
    const key = keys[0] as keyof typeof target.sources | undefined;
    return key ? (target.sources[key] ?? "environment") : "environment";
  }) as never,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.updateSettings,
  useClearScopedSettings: () => state.clearOverrides,
  useClearCommandAssistRow: () => state.clearAssistRow,
  useClearProjectOverrides: () => vi.fn(),
}));
import { CommanderSettingsSection } from "./CommanderSettings";
import { SettingsPageContainer } from "./settingsLayout";

const content = () => (
  <StrictMode>
    <div className="p-4">
      <CommanderSettingsSection />
    </div>
  </StrictMode>
);

function setup(options?: {
  readonly scopeKind?: "environment" | "project";
  readonly rawSettings?: Record<string, unknown>;
}) {
  state.scopeKind = options?.scopeKind ?? "environment";
  state.providers = PROVIDERS;
  state.secondComputer = false;
  state.rawSettings = options?.rawSettings ?? { ...DEFAULT_UNIFIED_SETTINGS };
  state.updateSettings.mockReset().mockResolvedValue(true);
  state.clearOverrides.mockReset();
  state.clearAssistRow.mockReset();
}

describe("CommanderSettingsSection", () => {
  it("shows dispatch and 6 assist rows, toggles assist, and commits concurrency limit on Enter", async () => {
    setup({
      rawSettings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        dispatchConcurrencyLimit: 2,
      },
    });
    await using screen = await render(content(), { router: "/settings/threads" });

    for (const heading of [
      "指挥",
      "写码",
      "复查",
      "只读查看",
      "出方案",
      "同时派出上限",
      "辅助",
      "起名",
      "现在在做什么",
      "走偏",
      "交回核对",
      "口语整理",
      "自动巡检",
    ]) {
      await expect.element(screen.getByRole("heading", { name: heading })).toBeVisible();
    }
    for (const role of ["写码模型", "复查模型", "只读查看模型", "出方案模型"]) {
      await expect
        .element(screen.getByRole("button", { name: role }))
        .toHaveTextContent("跟随默认模型");
    }
    for (const assist of [
      "起名模型",
      "现在在做什么模型",
      "走偏模型",
      "交回核对模型",
      "口语整理模型",
      "自动巡检模型",
    ]) {
      await expect
        .element(screen.getByRole("button", { name: assist }))
        .toHaveTextContent("跟随文本生成模型");
    }
    await expect.element(screen.getByRole("switch", { name: "启用起名" })).toBeChecked();
    await expect.element(screen.getByRole("switch", { name: "启用自动巡检" })).not.toBeChecked();
    const text = screen.container.textContent ?? "";
    for (const excluded of ["派谁做", "沉默", "单次时限", "到点就停止", "指挥守则", "租约"]) {
      expect(text).not.toContain(excluded);
    }

    await userEvent.click(screen.getByRole("switch", { name: "启用自动巡检" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      commandAssist: {
        patrol: { enabled: true, modelSelection: null },
      },
    });

    const limitInput = screen.getByRole("textbox", { name: "同时派出上限" });
    await expect.element(limitInput).toHaveValue("2");
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, "4{Enter}");
    expect(state.updateSettings).toHaveBeenCalledWith({ dispatchConcurrencyLimit: 4 });
  });

  it("writes a picked effort through the assist row traits picker", async () => {
    setup({
      rawSettings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        commandAssist: {
          ...DEFAULT_UNIFIED_SETTINGS.commandAssist,
          patrol: {
            enabled: true,
            modelSelection: { instanceId: codexId, model: "gpt-5.6" },
          },
        },
      },
    });
    await using screen = await render(content(), { router: "/settings/threads" });

    const patrolRowRoot = screen
      .getByRole("heading", { name: "自动巡检" })
      .element()
      .closest(".group\\/settings-row");
    expect(patrolRowRoot).not.toBeNull();
    if (patrolRowRoot === null) return;
    const buttons = [...patrolRowRoot.querySelectorAll("button")].filter(
      (button) => !button.getAttribute("aria-label")?.includes("查看此值的来源"),
    );
    // switch + model picker + traits picker: a row with a dedicated model shows three controls
    expect(
      buttons.map((button) => button.getAttribute("role") ?? button.getAttribute("aria-label")),
    ).toHaveLength(3);
    const traitsTrigger = buttons.find(
      (button) =>
        button.getAttribute("role") !== "switch" &&
        button.getAttribute("aria-label") !== "自动巡检模型" &&
        !button.getAttribute("aria-label")?.includes("恢复为默认值"),
    );
    expect(traitsTrigger).toBeDefined();
    if (traitsTrigger === undefined) return;
    await userEvent.click(traitsTrigger);
    const high = screen.getByText("高");
    await expect.element(high).toBeVisible();
    await userEvent.click(high);
    expect(state.updateSettings).toHaveBeenCalledWith({
      commandAssist: {
        patrol: {
          enabled: true,
          modelSelection: {
            instanceId: codexId,
            model: "gpt-5.6",
            options: [{ id: "effort", value: "high" }],
          },
        },
      },
    });
  });

  it("resets a customized assist row back to its default", async () => {
    setup({
      rawSettings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        commandAssist: {
          ...DEFAULT_UNIFIED_SETTINGS.commandAssist,
          patrol: {
            enabled: true,
            modelSelection: { instanceId: codexId, model: "gpt-5.6" },
          },
        },
      },
    });
    await using screen = await render(content(), { router: "/settings/threads" });

    await expect.element(screen.getByRole("switch", { name: "启用自动巡检" })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "将 自动巡检 恢复为默认值" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      commandAssist: {
        patrol: { enabled: false, modelSelection: null },
      },
    });
  });
  it("folds the commander group on one computer with default values and opens on click", async () => {
    setup();
    await using screen = await render(content(), { router: "/settings/threads" });

    await expect.element(page.getByTestId("unused-settings-fold-trigger")).toBeVisible();
    expect(screen.container.textContent).not.toContain("同时派出上限");
    await page.getByTestId("unused-settings-fold-trigger").click();
    await expect.element(page.getByRole("heading", { name: "指挥" })).toBeVisible();
    await expect.element(page.getByText("同时派出上限")).toBeVisible();
  });

  it("opens the commander group when search targets a row inside it", async () => {
    setup();
    await using _screen = await render(
      <SettingsPageContainer>
        <CommanderSettingsSection />
      </SettingsPageContainer>,
      { router: "/settings/threads#commander-assist-patrol" },
    );

    await expect.element(page.getByText("自动巡检")).toBeVisible();
  });

  it("shows the commander group without folding once there is a second computer", async () => {
    setup();
    state.secondComputer = true;
    await using _screen = await render(content(), { router: "/settings/threads" });

    await expect.element(page.getByRole("heading", { name: "指挥" })).toBeVisible();
    expect(document.querySelector('[data-testid="unused-settings-fold-trigger"]')).toBeNull();
  });

  it("fits within a 390px narrow mobile viewport without horizontal overflow", async () => {
    await page.viewport(390, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(1280, 800),
    };
    setup({
      rawSettings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        dispatchCodeModelSelection: { instanceId: claudeId, model: "claude-opus-4-8" },
        dispatchConcurrencyLimit: 3,
      },
    });
    await using _screen = await render(content(), { router: "/settings/threads" });

    await expect.element(page.getByRole("heading", { name: "指挥" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "全部恢复" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });
});
