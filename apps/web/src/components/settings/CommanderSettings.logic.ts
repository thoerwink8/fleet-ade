import {
  defaultCommandAssistRows,
  fillCommandAssistRows,
  type CommandAssistRow,
  type CommandAssistStep,
  type DispatchRole,
  type EnvironmentId,
  type ModelSelection,
  type ProjectScopedServerSettingKey,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  scopedSettingsAreMixed,
  scopedSettingsSource,
  type ScopedSettingSource,
  type ScopedSettingsTarget,
} from "./scopedSettings";
export type CommanderDispatchRoleKey =
  | "dispatchCodeModelSelection"
  | "dispatchReviewModelSelection"
  | "dispatchReadonlyModelSelection"
  | "dispatchPlanModelSelection";

export type CommanderDispatchSettingKey = CommanderDispatchRoleKey | "dispatchConcurrencyLimit";

export interface CommanderDispatchRoleConfig {
  readonly role: DispatchRole;
  readonly key: CommanderDispatchRoleKey;
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

export const COMMANDER_DISPATCH_ROLES: ReadonlyArray<CommanderDispatchRoleConfig> = [
  {
    role: "code",
    key: "dispatchCodeModelSelection",
    id: "commander-dispatch-code",
    title: "写码",
    description: "负责修改代码和跑验证；留空时跟随默认模型。",
  },
  {
    role: "review",
    key: "dispatchReviewModelSelection",
    id: "commander-dispatch-review",
    title: "复查",
    description: "负责代码审查与挑错；留空时跟随默认模型。",
  },
  {
    role: "readonly",
    key: "dispatchReadonlyModelSelection",
    id: "commander-dispatch-readonly",
    title: "只读查看",
    description: "负责检索、阅读和调研；留空时跟随默认模型。",
  },
  {
    role: "plan",
    key: "dispatchPlanModelSelection",
    id: "commander-dispatch-plan",
    title: "出方案",
    description: "负责分析需求和拟定计划；留空时跟随默认模型。",
  },
];
export interface CommanderAssistStepConfig {
  readonly step: CommandAssistStep;
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

export const COMMANDER_ASSIST_STEPS: ReadonlyArray<CommanderAssistStepConfig> = [
  {
    step: "naming",
    id: "commander-assist-naming",
    title: "起名",
    description: "为新会话和重新起名生成简短标题；留空时跟随文本生成模型。",
  },
  {
    step: "activity",
    id: "commander-assist-activity",
    title: "现在在做什么",
    description: "汇总子会话当前正在做的事；留空时跟随文本生成模型。",
  },
  {
    step: "drift",
    id: "commander-assist-drift",
    title: "走偏",
    description: "对照目标和「别碰」清单判断子会话是否跑偏；留空时跟随文本生成模型。",
  },
  {
    step: "handback",
    id: "commander-assist-handback",
    title: "交回核对",
    description: "子会话结束后核对目标与回报是否一致；留空时跟随文本生成模型。",
  },
  {
    step: "speech",
    id: "commander-assist-speech",
    title: "口语整理",
    description:
      "把指挥会话里的口语整理成目标、做完标准、别碰和要跑的测试；留空时跟随文本生成模型。",
  },
  {
    step: "patrol",
    id: "commander-assist-patrol",
    title: "自动巡检",
    description: "发现走偏或长时间没动静时自动发一次提醒；默认关闭。",
  },
];

export const COMMANDER_DISPATCH_SETTING_KEYS: readonly (CommanderDispatchSettingKey &
  ProjectScopedServerSettingKey)[] = [
  "dispatchCodeModelSelection",
  "dispatchReviewModelSelection",
  "dispatchReadonlyModelSelection",
  "dispatchPlanModelSelection",
  "dispatchConcurrencyLimit",
];

export const COMMANDER_PROJECT_OVERRIDE_KEYS: readonly ProjectScopedServerSettingKey[] = [
  ...COMMANDER_DISPATCH_SETTING_KEYS,
  "commandAssist",
];

export const COMMANDER_RESET_ALL_PATCH: ServerSettingsPatch = {
  dispatchCodeModelSelection: null,
  dispatchReviewModelSelection: null,
  dispatchReadonlyModelSelection: null,
  dispatchPlanModelSelection: null,
  dispatchConcurrencyLimit: null,
  commandAssist: defaultCommandAssistRows(),
};
export interface CommanderDispatchSettingsValues {
  readonly dispatchCodeModelSelection: ModelSelection | null;
  readonly dispatchReviewModelSelection: ModelSelection | null;
  readonly dispatchReadonlyModelSelection: ModelSelection | null;
  readonly dispatchPlanModelSelection: ModelSelection | null;
  readonly dispatchConcurrencyLimit: number | null;
}

/** Reads dispatch settings defensively so legacy snapshots without these keys default to null. */
export function readCommanderDispatchSettings(
  settings: Partial<ServerSettings>,
): CommanderDispatchSettingsValues {
  return {
    dispatchCodeModelSelection: settings.dispatchCodeModelSelection ?? null,
    dispatchReviewModelSelection: settings.dispatchReviewModelSelection ?? null,
    dispatchReadonlyModelSelection: settings.dispatchReadonlyModelSelection ?? null,
    dispatchPlanModelSelection: settings.dispatchPlanModelSelection ?? null,
    dispatchConcurrencyLimit: settings.dispatchConcurrencyLimit ?? null,
  };
}

export function readCommanderAssistRows(
  settings: Partial<ServerSettings>,
): Record<string, CommandAssistRow> {
  return fillCommandAssistRows(settings.commandAssist);
}
export function parseDispatchConcurrencyLimitDraft(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function commanderResetRowPatch(key: CommanderDispatchSettingKey): ServerSettingsPatch {
  return { [key]: null };
}

export function commanderResetAssistRowPatch(step: CommandAssistStep): ServerSettingsPatch {
  return { commandAssist: { [step]: defaultCommandAssistRows()[step] } };
}
export interface CommanderRoleModelPresentation {
  readonly saved: ModelSelection | null;
  readonly selection: ModelSelection | null;
  readonly providerNote: string | null;
  readonly usesDefault: boolean;
}

function providerNote(entry: ProviderInstanceEntry | undefined): string {
  if (!entry) return "这台电脑上没有这个智能体。";
  if (!entry.enabled) return `${entry.displayName} 已关闭。`;
  return `${entry.displayName} 不可用。`;
}

export function resolveCommanderRoleModelPresentation(input: {
  readonly saved: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
}): CommanderRoleModelPresentation {
  if (input.saved === null) {
    return {
      saved: null,
      selection: input.fallbackSelection,
      providerNote: null,
      usesDefault: true,
    };
  }
  const savedEntry = input.entries.find((entry) => entry.instanceId === input.saved?.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, input.saved);
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== input.saved.instanceId
  ) {
    return {
      saved: input.saved,
      selection: input.saved,
      providerNote: providerNote(savedEntry),
      usesDefault: false,
    };
  }
  return {
    saved: input.saved,
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
    usesDefault: false,
  };
}

export function canResetCommanderSettingRow(input: {
  readonly key: CommanderDispatchSettingKey;
  readonly isProjectScope: boolean;
  readonly targets: readonly Pick<ScopedSettingsTarget, "settings" | "sources">[];
  readonly mixed: boolean;
}): boolean {
  if (input.isProjectScope) {
    const source = scopedSettingsSource(input.targets, [input.key]);
    return source === "project" || source === "mixed";
  }
  if (input.mixed) return true;
  return input.targets.some((target) => (target.settings[input.key] ?? null) !== null);
}

export interface CommanderAssistEnvironmentSnapshot {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: {
    readonly settings: Pick<ServerSettings, "projectSettingsOverrides">;
  } | null;
}

export function isCommanderAssistRowMixed(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  step: CommandAssistStep,
): boolean {
  const first = targets[0];
  if (!first) return false;
  const firstRow = fillCommandAssistRows(first.settings.commandAssist)[step];
  return targets.some(
    (candidate) =>
      !Equal.equals(firstRow, fillCommandAssistRows(candidate.settings.commandAssist)[step]),
  );
}

export function commanderAssistRowSource(
  targets: readonly Pick<ScopedSettingsTarget, "environmentId" | "projectId">[],
  environments: readonly CommanderAssistEnvironmentSnapshot[],
  step: CommandAssistStep,
): ScopedSettingSource {
  if (targets.length === 0) return "environment";
  const byId = new Map(environments.map((env) => [env.environmentId, env]));
  const sources = new Set<"project" | "environment">();
  for (const target of targets) {
    if (target.projectId === null) {
      sources.add("environment");
      continue;
    }
    const override = byId.get(target.environmentId)?.serverConfig?.settings
      .projectSettingsOverrides[target.projectId]?.commandAssist;
    sources.add(
      override !== undefined && Object.hasOwn(override, step) ? "project" : "environment",
    );
  }
  return sources.size > 1 ? "mixed" : sources.has("project") ? "project" : "environment";
}

export function canResetCommanderAssistRow(input: {
  readonly step: CommandAssistStep;
  readonly isProjectScope: boolean;
  readonly targets: readonly Pick<
    ScopedSettingsTarget,
    "environmentId" | "projectId" | "settings" | "sources"
  >[];
  readonly environments?: readonly CommanderAssistEnvironmentSnapshot[];
  readonly mixed: boolean;
}): boolean {
  if (input.isProjectScope) {
    const source = commanderAssistRowSource(input.targets, input.environments ?? [], input.step);
    return source === "project" || source === "mixed";
  }
  if (input.mixed) return true;
  const defaultRow = defaultCommandAssistRows()[input.step];
  return input.targets.some(
    (target) =>
      !Equal.equals(fillCommandAssistRows(target.settings.commandAssist)[input.step], defaultRow),
  );
}

export function hasAnyCommanderSettingToReset(input: {
  readonly isProjectScope: boolean;
  readonly targets: readonly Pick<
    ScopedSettingsTarget,
    "environmentId" | "projectId" | "settings" | "sources"
  >[];
  readonly environments?: readonly CommanderAssistEnvironmentSnapshot[];
}): boolean {
  return (
    COMMANDER_DISPATCH_SETTING_KEYS.some((key) =>
      canResetCommanderSettingRow({
        key,
        isProjectScope: input.isProjectScope,
        targets: input.targets,
        mixed: scopedSettingsAreMixed(input.targets, [key]),
      }),
    ) ||
    COMMANDER_ASSIST_STEPS.some(({ step }) =>
      canResetCommanderAssistRow({
        step,
        isProjectScope: input.isProjectScope,
        targets: input.targets,
        ...(input.environments ? { environments: input.environments } : {}),
        mixed: isCommanderAssistRowMixed(input.targets, step),
      }),
    )
  );
}
