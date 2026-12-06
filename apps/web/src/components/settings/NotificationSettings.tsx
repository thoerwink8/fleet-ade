import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const soundEnabled = useScopedSettings((settings) => settings.notificationSoundEnabled);
  const updateSettings = useUpdateScopedSettings({ deviceOnly: true });
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <>
      <SettingsRow
        {...searchableSetting("thread-notifications")}
        description={
          permissionMessage ??
          "会话完成、失败或需要输入或批准时发送系统提醒。仅在此设备上打开 Fleet ADE 时生效。"
        }
        control={
          <Select
            value={mode}
            disabled={requesting}
            onValueChange={async (value) => {
              if (
                value !== "off" &&
                value !== "notifications" &&
                value !== "sound" &&
                value !== "notifications-and-sound"
              )
                return;
              setPermissionMessage(null);
              if (hasNotificationSound(value)) unlockNotificationAudio();
              if (hasDesktopNotifications(value)) {
                if (typeof Notification === "undefined" || !window.isSecureContext) {
                  setPermissionMessage(
                    "通知功能需要通过 HTTPS 访问的受支持浏览器，或使用桌面应用。仍可选择“仅声音”。",
                  );
                  return;
                }
                setRequesting(true);
                const permission = await settlePromise(() => Notification.requestPermission());
                setRequesting(false);
                if (permission._tag === "Failure") {
                  setPermissionMessage("此浏览器不支持通知。仍可选择“仅声音”。");
                  return;
                }
                if (permission.value !== "granted") {
                  setPermissionMessage(
                    "请在浏览器或系统设置中允许通知，然后重新选择此选项。仍可选择“仅声音”。",
                  );
                  return;
                }
              }
              updateSettings({ notificationMode: value });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label="会话通知">
              <SelectValue>{NOTIFICATION_MODE_LABELS[mode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        {...searchableSetting("notification-sound")}
        description="关掉后，完成和等你处理的通知照常弹出，只是不响。"
        control={
          <Switch
            checked={soundEnabled}
            onCheckedChange={(checked) => {
              if (checked) unlockNotificationAudio();
              updateSettings({ notificationSoundEnabled: checked });
            }}
            aria-label="通知声音"
          />
        }
      />
    </>
  );
}
