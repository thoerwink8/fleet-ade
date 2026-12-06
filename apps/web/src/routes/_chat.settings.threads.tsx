import { createFileRoute } from "@tanstack/react-router";

import { ArchivedThreadsPanel } from "../components/settings/ArchivedThreadsPanel";
import { RecentlyDeletedPanel } from "../components/settings/RecentlyDeletedPanel";
import { CommanderSettingsSection } from "../components/settings/CommanderSettings";
import { ChatSettingsPanel, ThreadsSettingsPanel } from "../components/settings/SettingsPanels";
import {
  SettingsEnvironmentScopeGate,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";

function SettingsThreadsRoute() {
  return (
    <SettingsPageContainer>
      <ChatSettingsPanel />
      <SettingsEnvironmentScopeGate>
        <ThreadsSettingsPanel />
        <CommanderSettingsSection />
      </SettingsEnvironmentScopeGate>
      <ArchivedThreadsPanel />
      <RecentlyDeletedPanel />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/threads")({
  component: SettingsThreadsRoute,
});
