import { CircleAlertIcon } from "lucide-react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { dismissComposerSendFailure, useComposerSendFailure } from "./composerSendFailureStore";

/**
 * Turns the active composer's pending send/recovery failure into a banner pinned above it.
 * The failure is scoped to its own thread or draft, so it reappears when you return and is
 * cleared when a retry succeeds, it is dismissed, or the target is deleted.
 */
export function useComposerSendFailureBanner(
  target: ComposerThreadTarget,
): ComposerBannerStackItem | null {
  const failure = useComposerSendFailure(target);
  if (!failure) return null;
  const actions =
    failure.actions.length > 0 ? (
      <>
        {failure.actions.map((action) => (
          <Button key={action.id} size="sm" variant="ghost" onClick={action.run}>
            {action.label}
          </Button>
        ))}
      </>
    ) : undefined;
  return {
    id: `composer-send-failure:${failure.id}`,
    variant: "error",
    group: "attention",
    icon: <CircleAlertIcon />,
    title: failure.title,
    ...(failure.description !== undefined ? { description: failure.description } : {}),
    ...(actions !== undefined ? { actions } : {}),
    dismissLabel: "关闭错误",
    onDismiss: () => dismissComposerSendFailure(target, failure.id),
  };
}
