import type { DesktopOpenAtLoginState } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import {
  coalesceCalls,
  OPEN_AT_LOGIN_REFRESH_DELAY_MS,
  openAtLoginChangeFailed,
  openAtLoginDescription,
  showsOpenAtLoginRow,
} from "./openAtLogin.logic";

function getBridge() {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.openAtLogin;
}

function loadState(setState: (state: DesktopOpenAtLoginState) => void) {
  getBridge()
    ?.getState()
    .then(setState)
    .catch(() => undefined);
}

/**
 * The login item belongs to the operating system, so the app keeps no copy of it: the state is
 * read when the row mounts and whenever the window regains focus, which is when a change made in
 * system settings becomes visible.
 */
function useDesktopOpenAtLogin() {
  const [state, setState] = useState<DesktopOpenAtLoginState | undefined>(undefined);
  const [pending, setPending] = useState(false);

  const refresh = () => loadState(setState);

  // Keeps the row in step with the operating system's login items, which change outside the app.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window focus listeners and the first read of a native setting
  useEffect(() => {
    loadState(setState);
    const refreshSoon = coalesceCalls(() => loadState(setState), OPEN_AT_LOGIN_REFRESH_DELAY_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshSoon.call();
    };
    window.addEventListener("focus", refreshSoon.call);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      refreshSoon.cancel();
      window.removeEventListener("focus", refreshSoon.call);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const setEnabled = (enabled: boolean) => {
    const bridge = getBridge();
    if (!bridge || pending) return;
    setPending(true);
    bridge
      .setEnabled(enabled)
      .then((result) => {
        setState(result);
        if (openAtLoginChangeFailed(enabled, result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "无法设置开机启动",
              description: "系统没有接受这次更改。请在系统设置的启动项里检查。",
            }),
          );
        }
      })
      .catch((error: unknown) => {
        refresh();
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "无法设置开机启动",
            description: error instanceof Error ? error.message : "出了点问题。",
          }),
        );
      })
      .finally(() => setPending(false));
  };

  return { state, pending, setEnabled };
}

export function OpenAtLoginSettingsRow() {
  const { state, pending, setEnabled } = useDesktopOpenAtLogin();
  if (!state || !showsOpenAtLoginRow(state)) return null;

  return (
    <SettingsRow
      {...searchableSetting("open-at-login")}
      description={openAtLoginDescription(state)}
      control={
        <Switch
          checked={state.enabled}
          disabled={pending || state.unavailable !== null}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label={"开机时启动"}
        />
      }
    />
  );
}
