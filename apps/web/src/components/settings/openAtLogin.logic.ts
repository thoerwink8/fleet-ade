import type { DesktopOpenAtLoginState } from "@t3tools/contracts";

export function openAtLoginDescription(state: DesktopOpenAtLoginState): string {
  switch (state.unavailable) {
    case "unpackaged":
      return "开发版不能设置开机启动，以免把开发目录写进系统的登录项。";
    case "portable":
      return "便携版不能设置开机启动，因为它所在的位置可能被移动或删除。请安装后再设置。";
    default:
      return "登录这台电脑后自动启动，不弹出窗口：Windows 留在托盘，macOS 留在程序坞。后台服务照常运行，其他设备仍可连接。开机启动时不会自动连接其他电脑，也不会让智能体开始新的一轮。这里显示的是系统登录项的实际状态，在系统设置里关掉后也会显示为关闭。";
  }
}

/** The system is the authority: a change it did not take is a failure, whatever the click asked. */
export function openAtLoginChangeFailed(
  requested: boolean,
  result: DesktopOpenAtLoginState,
): boolean {
  return result.enabled !== requested;
}

/** Linux has no login item API, so the row does not exist there. */
export function showsOpenAtLoginRow(state: DesktopOpenAtLoginState | undefined): boolean {
  return state !== undefined && state.unavailable !== "platform";
}

/** Window focus and visibility fire together; one read serves both. */
export function coalesceCalls(run: () => void, delayMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, delayMs);
    },
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

export const OPEN_AT_LOGIN_REFRESH_DELAY_MS = 150;
