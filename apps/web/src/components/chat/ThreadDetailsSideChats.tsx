import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { MessagesSquareIcon } from "lucide-react";
import { useState } from "react";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { openSideChatTab } from "../../lib/sideChatPane";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { useHiddenThreadKeys, useThreadRelationshipShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  presentSideChatsGroup,
  type SideChatInput,
  type SideChatRow,
} from "./threadDetailsSideChats.logic";

function SideChatRowButton(props: {
  readonly row: SideChatRow;
  readonly onOpen: (id: ThreadId) => void;
}) {
  const { row } = props;
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        aria-label={row.title}
        className="fa-task"
        data-side-chat-id={row.id}
        onClick={() => props.onOpen(row.id)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            props.onOpen(row.id);
          }
        }}
      >
        <span className="ty">
          <MessagesSquareIcon className="fa-ic" aria-hidden />
        </span>
        <span className="t">
          <Tooltip>
            <TooltipTrigger render={<span className="x" />}>{row.title}</TooltipTrigger>
            <TooltipPopup side="top">{row.title}</TooltipPopup>
          </Tooltip>
        </span>
        <span className="end">
          <span className="tm" data-side-chat-status>
            {row.statusWord}
          </span>
        </span>
      </div>
    </li>
  );
}

/**
 * The 侧聊 group under 后台任务: this session's side chats, each opening its tab. Side chats with
 * no tab open and nothing going on fold under 已关闭. Like 定时, it reuses the 后台任务 section's
 * styles through the same data attribute and is not counted in that section's heading.
 */
export function ThreadDetailsSideChats(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const relationshipShells = useThreadRelationshipShells(ref);
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const hiddenKeys = useHiddenThreadKeys();
  const surfaces = useRightPanelStore(
    (state) => state.byThreadKey[scopedThreadKey(rightPanelHostRef(ref))]?.surfaces,
  );
  const navigate = useNavigate();
  const [closedOpen, setClosedOpen] = useState(false);

  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const thread of [...relationshipShells, ...(archivedShells ?? [])]) {
    if (!shells.has(thread.id)) shells.set(thread.id, thread);
  }
  const sideChats = [...shells.values()].filter(
    (thread) =>
      thread.lineage.sideChat === true &&
      thread.lineage.parentThreadId === props.threadId &&
      !hiddenKeys.has(threadKey({ environmentId: props.environmentId, threadId: thread.id })),
  );
  const chats: SideChatInput[] = sideChats.map((thread) => ({
    id: thread.id,
    title: thread.title,
    status: thread.activityRunStatus ?? thread.status,
    createdAtMs: DateTime.toEpochMillis(thread.createdAt),
  }));
  const group = presentSideChatsGroup({
    chats,
    openThreadIds: new Set(
      (surfaces ?? []).flatMap((surface) =>
        surface.kind === "side-chat" ? [surface.threadId] : [],
      ),
    ),
  });
  if (group === null) return null;

  // An idle child can be left out of the shell; opening one loads its own detail.
  const open = (threadId: ThreadId) => {
    if (openSideChatTab(ref, shells.get(threadId) ?? null)) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(props.environmentId, threadId)),
    });
  };

  return (
    <section
      className="fa-sec"
      aria-labelledby="thread-details-side-chats-heading"
      data-thread-details-tasks
      data-thread-details-side-chats
    >
      <div className="fa-sec__h" id="thread-details-side-chats-heading">
        {group.heading}
      </div>
      <div className="fa-sec__b">
        <ul
          aria-label="侧聊"
          data-thread-details-side-chats-list
          className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0"
        >
          {group.rows.map((row) => (
            <SideChatRowButton key={row.id} row={row} onOpen={open} />
          ))}
          {group.closed.length > 0 ? (
            <>
              <li>
                <button
                  type="button"
                  className="note ade-touch-target"
                  data-side-chats-closed-toggle
                  aria-expanded={closedOpen}
                  onClick={() => setClosedOpen((value) => !value)}
                >
                  已关闭 {group.closed.length}
                </button>
              </li>
              {closedOpen
                ? group.closed.map((row) => (
                    <SideChatRowButton key={row.id} row={row} onOpen={open} />
                  ))
                : null}
            </>
          ) : null}
        </ul>
      </div>
    </section>
  );
}
