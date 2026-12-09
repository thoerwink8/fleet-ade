import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  type ChatWidth,
  type EnvironmentIdentificationMode,
} from "@t3tools/contracts/settings";
import {
  resolveSidebarStageBackdropVariant,
  type SidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { useTheme } from "../../hooks/useTheme";
import type { ThemePreferenceMode } from "../../themePalette";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { notifyAppearanceSaveFailure } from "../CommandPaletteAppearanceItems";
import { AdvancedSettings } from "./AdvancedSettings";
import { MATH_RENDERING_DESCRIPTION } from "./AppearanceSettingsPanel.logic";
import { TypographySection } from "./TypographySettings";
import { ThreadDetailsItemsRow } from "./ThreadDetailsItemsRow";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: "背景图",
  "nightly-artwork": "Nightly 背景图",
  "dev-artwork": "开发版背景图",
  pill: "版本标签",
  none: "无",
};

// The default "artwork" follows the running channel, so it is labeled as that channel's art,
// or as "无" on Latest. The other channel's art is offered as a fixed choice.
function environmentIdentificationOptions(
  stageVariant: SidebarStageBackdropVariant | null,
): ReadonlyArray<readonly [EnvironmentIdentificationMode, string]> {
  if (stageVariant === "dev") {
    return [
      ["artwork", "开发版背景图"],
      ["nightly-artwork", "Nightly 背景图"],
      ["pill", "版本标签"],
      ["none", "无"],
    ];
  }
  if (stageVariant === "nightly") {
    return [
      ["artwork", "Nightly 背景图"],
      ["dev-artwork", "开发版背景图"],
      ["pill", "版本标签"],
      ["none", "无"],
    ];
  }
  return [
    ["artwork", "无"],
    ["nightly-artwork", "Nightly 背景图"],
    ["dev-artwork", "开发版背景图"],
  ];
}

const APPEARANCE_MODE_LABELS: Record<ThemePreferenceMode, string> = {
  system: "跟随系统",
  light: "浅色",
  dark: "深色",
};

const CHAT_WIDTH_LABELS: Record<ChatWidth, string> = {
  comfortable: "适中",
  wide: "宽",
  full: "全宽",
};

export function AppearanceSettingsPanel() {
  const { appearanceMode, setAppearanceMode } = useTheme();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const environmentStageLabel = useEnvironmentStageLabel();
  const environmentStageVariant = resolveSidebarStageBackdropVariant(environmentStageLabel);
  const environmentIdentificationOptionList =
    environmentIdentificationOptions(environmentStageVariant);
  const environmentIdentificationLabel =
    environmentIdentificationOptionList.find(
      ([value]) => value === settings.environmentIdentificationMode,
    )?.[1] ?? ENVIRONMENT_IDENTIFICATION_LABELS[settings.environmentIdentificationMode];
  const environmentIdentificationDescription = environmentStageVariant
    ? "选择开发版与 Nightly 环境的标识方式。"
    : "在侧边栏顶部显示开发版或 Nightly 背景图。";
  return (
    <SettingsPageContainer>
      <SettingsSection id="appearance" title="颜色">
        <SettingsRow
          {...searchableSetting("color-scheme")}
          description="选择浅色或深色，或跟随电脑的外观设置。"
          resetAction={
            appearanceMode !== "system" ? (
              <SettingResetButton
                label="配色模式"
                onClick={() => {
                  if (!setAppearanceMode("system")) notifyAppearanceSaveFailure();
                }}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={appearanceMode}
                onValueChange={(value) => {
                  if (value === "system" || value === "light" || value === "dark") {
                    if (!setAppearanceMode(value)) notifyAppearanceSaveFailure();
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label="配色模式">
                  <SelectValue>{APPEARANCE_MODE_LABELS[appearanceMode]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="system">{APPEARANCE_MODE_LABELS.system}（默认）</SelectItem>
                  <SelectItem value="light">{APPEARANCE_MODE_LABELS.light}</SelectItem>
                  <SelectItem value="dark">{APPEARANCE_MODE_LABELS.dark}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection id="appearance-interface" title="界面">
        <SettingsRow
          {...searchableSetting("chat-width")}
          description="设置大屏幕上消息和输入框的最大宽度。"
          resetAction={
            settings.chatWidth !== DEFAULT_UNIFIED_SETTINGS.chatWidth ? (
              <SettingResetButton
                label="会话宽度"
                onClick={() => updateSettings({ chatWidth: DEFAULT_UNIFIED_SETTINGS.chatWidth })}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.chatWidth}
                onValueChange={(value) => {
                  if (value === "comfortable" || value === "wide" || value === "full")
                    updateSettings({ chatWidth: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label="会话宽度">
                  <SelectValue>{CHAT_WIDTH_LABELS[settings.chatWidth]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="comfortable">
                    {CHAT_WIDTH_LABELS.comfortable}（默认）
                  </SelectItem>
                  <SelectItem value="wide">{CHAT_WIDTH_LABELS.wide}</SelectItem>
                  <SelectItem value="full">{CHAT_WIDTH_LABELS.full}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <ThreadDetailsItemsRow />
        <SettingsRow
          {...searchableSetting("math-rendering")}
          description={MATH_RENDERING_DESCRIPTION}
          resetAction={
            settings.mathRenderingEnabled !== DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled ? (
              <SettingResetButton
                label="数学公式渲染"
                onClick={() =>
                  updateSettings({
                    mathRenderingEnabled: DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.mathRenderingEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ mathRenderingEnabled: Boolean(checked) })
              }
              aria-label="渲染数学公式"
            />
          }
        />
        <AdvancedSettings
          targetIds={[
            searchableSetting("environment-identification").id,
            // Environment identification's search result lands on this section.
            "appearance-interface",
            searchableSetting("composer-context").id,
          ]}
        >
          <SettingsRow
            {...searchableSetting("environment-identification")}
            description={environmentIdentificationDescription}
            resetAction={
              settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
                <SettingResetButton
                  label="环境标识"
                  onClick={() =>
                    updateSettings({
                      environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={settings.environmentIdentificationMode}
                onValueChange={(value) => {
                  const option = environmentIdentificationOptionList.find(
                    ([optionValue]) => optionValue === value,
                  );
                  if (option) updateSettings({ environmentIdentificationMode: option[0] });
                }}
              >
                <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="环境标识">
                  <SelectValue>{environmentIdentificationLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {environmentIdentificationOptionList.map(([value, label]) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            {...searchableSetting("composer-context")}
            description="会话开始后，仍在输入框下方显示分支和工作树控件。"
            resetAction={
              settings.persistComposerContextStrip !==
              DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip ? (
                <SettingResetButton
                  label="输入框上下文"
                  onClick={() =>
                    updateSettings({
                      persistComposerContextStrip:
                        DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.persistComposerContextStrip}
                onCheckedChange={(checked) =>
                  updateSettings({ persistComposerContextStrip: Boolean(checked) })
                }
                aria-label="在活跃会话中保持输入框上下文可见"
              />
            }
          />
        </AdvancedSettings>
      </SettingsSection>

      <TypographySection />
    </SettingsPageContainer>
  );
}
