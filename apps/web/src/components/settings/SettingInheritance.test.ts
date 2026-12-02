import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("worktree cleanup inheritance", () => {
  it("distinguishes project and environment worktree cleanup policies", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeCleanup: {
        mode: "custom" as const,
        rules: DEFAULT_SERVER_SETTINGS.storageCleanup,
      },
      projectSettingsOverrides: {
        [projectId]: { worktreeCleanup: { mode: "off" as const } },
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "笔记本电脑",
        projectId,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "worktreeCleanup",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["project", "关", true],
      ["environment", "自定义", false],
      ["built-in", "未设置", false],
    ]);
  });
});

describe("settingInheritanceLayers", () => {
  it("identifies the background activity profile supplied by each layer", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "performance" as const,
        overrides: {},
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "笔记本电脑",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "backgroundActivity",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "性能", true],
      ["built-in", "均衡", false],
    ]);
  });

  it("shows the checkout's t3.json as a layer for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromFile = settingInheritanceLayers(
      {
        environmentId,
        label: "笔记本电脑",
        projectId,
        ...resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file),
      },
      DEFAULT_SERVER_SETTINGS,
      "defaultThreadEnvMode",
    );
    expect(fromFile.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["项目", "继承", false],
      ["笔记本电脑", "继承", false],
      ["t3.json", "新工作树", true],
      ["默认", "项目目录", false],
    ]);
    const settings = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" as const };
    const fromEnvironment = settingInheritanceLayers(
      {
        environmentId,
        label: "笔记本电脑",
        projectId,
        ...resolveProjectSettings(settings, projectId, null, file),
      },
      settings,
      "defaultThreadEnvMode",
    );
    expect(fromEnvironment.map((layer) => [layer.value, layer.effective])).toEqual([
      ["继承", false],
      ["项目目录", true],
      ["继承", false],
      ["项目目录", false],
    ]);
  });

  it("shows a catalog model name and keeps an unknown slug", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const selection = { instanceId, model: "claude-opus-4-5" };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { defaultModelSelection: selection },
      },
    };
    const target = {
      environmentId,
      label: "笔记本电脑",
      projectId,
      ...resolveProjectSettings(settings, projectId),
    };
    const named = settingInheritanceLayers(target, settings, "defaultModelSelection", [
      {
        instanceId,
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-4-5", name: "Claude Opus 4.5" }],
      },
    ]);
    expect(named.find((layer) => layer.effective)?.value).toBe("Claude Opus 4.5");
    const unknown = settingInheritanceLayers(target, settings, "defaultModelSelection", [
      { instanceId, driver: "claudeAgent", models: [] },
    ]);
    expect(unknown.find((layer) => layer.effective)?.value).toBe("claude-opus-4-5");
    const unmatched = settingInheritanceLayers(target, settings, "defaultModelSelection", [
      {
        instanceId: ProviderInstanceId.make("other"),
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-4-5", name: "Claude Opus 4.5" }],
      },
    ]);
    expect(unmatched.find((layer) => layer.effective)?.value).toBe("claude-opus-4-5");
  });
});
