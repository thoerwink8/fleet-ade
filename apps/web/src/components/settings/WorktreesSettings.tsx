import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { AdvancedSettings } from "./AdvancedSettings";
import { BranchNamingSettings } from "./BranchNamingSettings";
import { WorktreeSubmodulesRow } from "./ProjectDefaultsSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { WorktreeCleanupSection, WorktreesDirectoryRow } from "./StorageSettings";
import { UnusedSettingsFold } from "./UnusedSettingsFold";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { WORKTREE_FOLD_TARGET_IDS, worktreeSettingsChanged } from "./unusedSettingsFold.logic";

function StartFromRemoteRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newWorktreesStartFromOrigin"]}
      {...searchableSetting("start-from-origin")}
      description="使用基准分支所跟踪的远程分支的最新提交，即使名称不同。未跟踪远程分支时，使用 origin 上的同名分支。远程分支不存在时，使用本地分支。"
      resetAction={
        settings.newWorktreesStartFromOrigin !==
        DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
          <SettingResetButton
            label="新工作树从远程分支开始"
            onClick={() =>
              updateSettings({
                newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["newWorktreesStartFromOrigin"]}
          checked={settings.newWorktreesStartFromOrigin}
          onCheckedChange={(checked) =>
            updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
          }
          aria-label="默认从远程分支创建新工作树"
        />
      }
    />
  );
}

export function WorktreesSettingsPanel() {
  const { scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  const settings = useScopedSettings();

  return (
    <SettingsPageContainer>
      <UnusedSettingsFold
        title="工作树"
        hint="已默认自动删除已合并的工作树；创建、分支、清理也在这里"
        targetIds={WORKTREE_FOLD_TARGET_IDS}
        changedFromDefault={worktreeSettingsChanged(settings)}
      >
        <SettingsSection id="worktree-creation" title="创建">
          {!isProjectScope && <WorktreesDirectoryRow />}
          <StartFromRemoteRow />
          <AdvancedSettings targetIds={[searchableSetting("worktree-submodules").id]}>
            <WorktreeSubmodulesRow />
          </AdvancedSettings>
        </SettingsSection>
        <SettingsSection id="worktree-branches" title="分支">
          <BranchNamingSettings />
        </SettingsSection>
        <WorktreeCleanupSection />
      </UnusedSettingsFold>
    </SettingsPageContainer>
  );
}
