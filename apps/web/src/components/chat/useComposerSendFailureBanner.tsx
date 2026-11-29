import { CircleAlertIcon } from "lucide-react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { dismissComposerSendFailure, useComposerSendFailures } from "./composerSendFailureStore";

/** Turns the active composer's send/recovery failures into banners pinned above it. */
export function useComposerSendFailureBanners(
  target: ComposerThreadTarget,
): ReadonlyArray<ComposerBannerStackItem> {
  return useComposerSendFailures(target).map((failure) => ({
    id: `composer-send-failure:${failure.id}`,
    variant: "error",
    group: "attention",
    icon: <CircleAlertIcon />,
    title: failure.title,
    ...(failure.description !== undefined ? { description: failure.description } : {}),
    ...(failure.actions.length > 0
      ? {
          actions: (
            <>
              {failure.actions.map((action) => (
                <Button key={action.id} size="sm" variant="ghost" onClick={action.run}>
                  {action.label}
                </Button>
              ))}
            </>
          ),
        }
      : {}),
    dismissLabel: "关闭错误",
    onDismiss: () => dismissComposerSendFailure(target, failure.id),
  }));
}
