import { createElement, Fragment } from "react";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ErrorDetailsDisclosure } from "./ErrorDetailsDisclosure";
import type { ComposerBannerActionFailure } from "./composerSendFailure.logic";

export function withComposerBannerActionFailure(
  item: ComposerBannerStackItem,
  failure: ComposerBannerActionFailure | undefined,
  onDismiss: () => void,
): ComposerBannerStackItem {
  if (!failure) return item;
  return {
    ...item,
    variant: "error",
    title: failure.title,
    description: failure.description,
    dismissLabel: "关闭操作错误",
    onDismiss,
    children:
      failure.detail === undefined
        ? null
        : createElement(
            Fragment,
            null,
            item.children,
            createElement(ErrorDetailsDisclosure, { detail: failure.detail }),
          ),
  };
}
