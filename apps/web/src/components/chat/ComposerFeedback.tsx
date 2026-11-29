import {
  codexFeedbackNotice,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import { MessageSquareIcon } from "lucide-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { withComposerBannerActionFailure } from "./composerBannerActionFailure";
import type { ComposerBannerActionFailure } from "./composerSendFailure.logic";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function feedbackBannerItem(
  submission: CodexFeedbackSubmission,
  onDismiss: () => void,
  actionFailure?: ComposerBannerActionFailure,
  reportActionFailure?: (id: string, failure: ComposerBannerActionFailure) => void,
  dismissActionFailure?: (id: string) => void,
): ComposerBannerStackItem | null {
  const notice = codexFeedbackNotice(submission);
  if (!notice) return null;
  const id = `feedback:${submission.id}`;
  const item: ComposerBannerStackItem = {
    id,
    variant:
      submission.status === "failed" ? "error" : submission.status === "sent" ? "success" : "info",
    icon: <MessageSquareIcon />,
    ...notice,
    actions:
      submission.status === "sent" ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            dismissActionFailure?.(id);
            void writeTextToClipboard(submission.feedbackId, "Codex 反馈会话 ID").catch(
              (error: unknown) => {
                reportActionFailure?.(id, {
                  title: "无法复制会话 ID",
                  description: error instanceof Error ? error.message : "发生错误。",
                });
              },
            );
          }}
        >
          复制 ID
        </Button>
      ) : undefined,
    ...(submission.status !== "uploading" ? { dismissLabel: "关闭反馈提示", onDismiss } : {}),
  };
  return withComposerBannerActionFailure(item, actionFailure, () => dismissActionFailure?.(id));
}
