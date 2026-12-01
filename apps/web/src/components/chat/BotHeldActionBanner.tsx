import { useAtomValue } from "@effect/atom-react";
import {
  HELD_ACTION_PERMISSION_INPUT,
  heldActionResolveCommand,
  type HeldActionResolution,
} from "@t3tools/client-runtime/state/bot-held-actions";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ThreadHeldAction } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ProjectId, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { ShieldQuestionIcon } from "lucide-react";
import { useState } from "react";

import { useProject } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { ThreadContextChip } from "../ThreadContextChip";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  HELD_ACTION_PERMIT_NOTE,
  HELD_ACTION_READ_ONLY_REASON,
  heldActionOrigin,
  heldActionNamesEnvironment,
  heldActionProjectId,
  heldActionShown,
  heldActionOutcomeText,
  heldActionTitle,
  type HeldActionOutcome,
} from "./botHeldActions.logic";

function HeldActionBody(props: {
  readonly environmentId: EnvironmentId;
  readonly currentThreadId: ThreadId;
  readonly held: ThreadHeldAction;
  readonly timestampFormat: TimestampFormat;
}) {
  const { environmentId, held } = props;
  const projectId = heldActionProjectId(held);
  const project = useProject(
    projectId === null ? null : scopeProjectRef(environmentId, ProjectId.make(projectId)),
  );
  // Listing the links probes each linked computer, so only a task for one asks.
  const linkedEnvironments = useLinkedEnvironments(
    heldActionNamesEnvironment(held) ? environmentId : null,
  );
  const shown = heldActionShown(held, project?.title ?? null, linkedEnvironments);
  const origin = heldActionOrigin({
    originThreadId: held.threadId,
    currentThreadId: props.currentThreadId,
  });
  const canResolve = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      environmentId,
      HELD_ACTION_PERMISSION_INPUT,
    ),
  );
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    label: "resolve held bot action",
    reportFailure: false,
    reportDefect: false,
  });
  const [outcome, setOutcome] = useState<HeldActionOutcome>({ status: "idle" });
  const sending = outcome.status === "sending";
  const answered = outcome.status === "answered";

  const answer = async (resolution: HeldActionResolution) => {
    if (!canResolve || sending || answered) return;
    setOutcome({ status: "sending", resolution });
    const result = await dispatch({
      environmentId,
      input: heldActionResolveCommand(held, resolution),
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        setOutcome({ status: "idle" });
        return;
      }
      const error = squashAtomCommandFailure(result);
      setOutcome({
        status: "failed",
        message: error instanceof Error ? `无法提交：${error.message}` : "无法提交，请重试。",
      });
      return;
    }
    setOutcome({ status: "answered", resolution });
  };

  const note = heldActionOutcomeText(outcome);
  return (
    <div className="flex min-w-0 flex-col gap-2 ps-8 pb-1" data-held-action-id={held.id}>
      {shown.kind === "code" ? (
        <code
          aria-label="暂缓的动作"
          className="block max-h-40 min-w-0 overflow-auto whitespace-pre-wrap font-mono text-xs leading-5 text-foreground select-text wrap-anywhere"
          tabIndex={0}
        >
          {shown.text}
        </code>
      ) : (
        <span aria-label="暂缓的动作" className="min-w-0 text-sm text-foreground wrap-anywhere">
          {shown.text}
        </span>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
        <span>发起：</span>
        {origin.kind === "current" ? (
          <span>当前会话</span>
        ) : (
          <ThreadContextChip
            record={{
              environmentId,
              threadId: ThreadId.make(origin.threadId),
              title: "较早的会话",
            }}
          />
        )}
        <span>
          {" · "}暂缓于 {formatDayAwareTimestamp(held.createdAt, props.timestampFormat)}
          {" · "}
          {HELD_ACTION_PERMIT_NOTE}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={!canResolve || sending || answered}
          onClick={() => void answer("approve")}
        >
          批准
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={!canResolve || sending || answered}
          onClick={() => void answer("decline")}
        >
          拒绝
        </Button>
      </div>
      {!canResolve ? (
        <span className="text-xs text-muted-foreground">{HELD_ACTION_READ_ONLY_REASON}</span>
      ) : null}
      {note === null ? null : (
        <span
          role={outcome.status === "failed" ? "alert" : "status"}
          className="text-xs text-muted-foreground"
        >
          {note}
        </span>
      )}
    </div>
  );
}

/** One card above the composer for each action the bot tried that waits for a maintainer. */
export function botHeldActionBannerItems(input: {
  readonly environmentId: EnvironmentId;
  readonly currentThreadId: ThreadId;
  readonly heldActions: ReadonlyArray<ThreadHeldAction>;
  readonly timestampFormat: TimestampFormat;
}): ComposerBannerStackItem[] {
  return input.heldActions.map((held) => ({
    id: `bot-held-action:${held.id}`,
    variant: "warning",
    group: "attention",
    icon: <ShieldQuestionIcon />,
    title: heldActionTitle(held),
    children: (
      <HeldActionBody
        environmentId={input.environmentId}
        currentThreadId={input.currentThreadId}
        held={held}
        timestampFormat={input.timestampFormat}
      />
    ),
  }));
}
