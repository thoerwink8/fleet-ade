import type { ScopedThreadRef } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { openThreadInNewWindow, openThreadInNewWindowFailureTitle } from "../threadWindow";

/** Opens the thread in its own window or tab, and says so when the browser or the app refuses. */
export function openThreadInNewWindowOrToast(threadRef: ScopedThreadRef): void {
  void openThreadInNewWindow(threadRef).then((opened) => {
    if (opened) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: openThreadInNewWindowFailureTitle(),
        description: "请稍后再试，网页端还需允许这个页面打开新标签页。",
      }),
    );
  });
}
