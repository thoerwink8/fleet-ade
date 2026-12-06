import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";

import { isElectron } from "./env";

/**
 * The desktop app opens a thread alone in a window of its own: the page address carries
 * `?window=thread` and the thread in its hash route. The web app opens an ordinary tab instead.
 */
export function parseThreadWindowLocation(input: {
  readonly search: string;
  readonly hash: string;
}): ScopedThreadRef | null {
  if (new URLSearchParams(input.search).get("window") !== "thread") return null;
  const [, environmentPart, threadPart, ...rest] = input.hash.replace(/^#/, "").split("/");
  if (!environmentPart || !threadPart || rest.length > 0) return null;
  try {
    return {
      environmentId: EnvironmentId.make(decodeURIComponent(environmentPart)),
      threadId: ThreadId.make(decodeURIComponent(threadPart)),
    };
  } catch {
    return null;
  }
}

/** The thread this window was opened for, or null in the main window and in browsers. */
export const threadWindowRef: ScopedThreadRef | null =
  isElectron && typeof window !== "undefined"
    ? parseThreadWindowLocation({ search: window.location.search, hash: window.location.hash })
    : null;

export const isThreadWindow = threadWindowRef !== null;

export function threadTabUrl(origin: string, threadRef: ScopedThreadRef): string {
  return new URL(
    `/${encodeURIComponent(threadRef.environmentId)}/${encodeURIComponent(threadRef.threadId)}`,
    origin,
  ).href;
}

/** What the menu entry says, which names the surface the thread opens in. */
export function openInNewWindowLabel(): string {
  return isElectron ? "在新窗口打开" : "在新标签页打开";
}

/** The error toast names the same surface as the entry that failed. */
export function openThreadInNewWindowFailureTitle(): string {
  return isElectron ? "无法在新窗口打开会话" : "无法在新标签页打开会话";
}

/** Resolves false when the window or tab could not be opened. */
export async function openThreadInNewWindow(threadRef: ScopedThreadRef): Promise<boolean> {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    try {
      await bridge.openThreadWindow(threadRef);
      return true;
    } catch {
      return false;
    }
  }
  // `noopener` would make window.open return null even on success, so the opener is cut by hand.
  const tab = window.open(threadTabUrl(window.location.origin, threadRef), "_blank");
  if (tab === null) return false;
  tab.opener = null;
  return true;
}
