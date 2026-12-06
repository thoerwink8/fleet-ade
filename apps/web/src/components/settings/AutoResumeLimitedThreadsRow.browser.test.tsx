import "~/index.css";
import { EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ScopedSettingsPatch } from "./scopedSettings";

const envId = EnvironmentId.make("env-1");

const state = vi.hoisted(() => ({
  rawSettings: {} as Record<string, unknown>,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => Promise<boolean>>(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([envId]),
}));

const envEntry = () => ({
  environmentId: envId,
  label: "本机",
  connection: { phase: "connected" },
  serverConfig: {
    settings: state.rawSettings,
    environment: { platform: "linux", capabilities: {} },
  },
});

function buildTarget() {
  const resolved = resolveProjectSettings(state.rawSettings as unknown as ServerSettings, null);
  return {
    resolved,
    target: {
      environmentId: envId,
      label: "本机",
      projectId: null,
      settings: resolved.settings,
      sources: resolved.sources,
    },
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useOptionalSettingsScope: (() => buildScope()) as never,
  useSettingsScope: (() => buildScope()) as never,
}));

function buildScope() {
  const { target } = buildTarget();
  return {
    scope: { kind: "environment", environmentIds: [envId], members: [] },
    groups: [],
    search: {},
    environments: [envEntry()],
    connectedEnvironments: [envEntry()],
    environment: envEntry(),
    targets: [target],
    target,
    singleEnvironment: false,
    deviceOnly: false,
    selectScope: vi.fn(),
  };
}

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => buildTarget().resolved.settings as unknown as UnifiedSettings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingSource: (() => "environment") as never,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.updateSettings,
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

import { AutoResumeLimitedThreadsRow } from "./SettingsPanels";

function setup(stored: Record<string, unknown>) {
  state.rawSettings = { ...DEFAULT_UNIFIED_SETTINGS, ...stored };
  state.updateSettings.mockReset().mockResolvedValue(true);
}

const content = () => (
  <div className="p-4">
    <AutoResumeLimitedThreadsRow />
  </div>
);

describe("AutoResumeLimitedThreadsRow", () => {
  it("shows by billing for a setting that was never set, and writes the picked mode", async () => {
    setup({});
    await using screen = await render(content(), { router: "/settings/threads" });
    const select = screen.getByRole("combobox", { name: "用量限制解除后继续" });
    await expect.element(select).toHaveTextContent("按计费方式");
    expect(screen.container.textContent).toContain("API 密钥");

    await userEvent.click(select);
    await userEvent.click(screen.getByRole("option", { name: "从不" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      autoResumeLimitedThreadsMode: "never",
      autoResumeLimitedThreads: false,
    });
  });

  it("shows a stored on as always and a stored off as never", async () => {
    setup({ autoResumeLimitedThreads: true });
    {
      await using screen = await render(content(), { router: "/settings/threads" });
      await expect
        .element(screen.getByRole("combobox", { name: "用量限制解除后继续" }))
        .toHaveTextContent("总是");
    }
    setup({ autoResumeLimitedThreads: false });
    await using screen = await render(content(), { router: "/settings/threads" });
    await expect
      .element(screen.getByRole("combobox", { name: "用量限制解除后继续" }))
      .toHaveTextContent("从不");
  });
});
