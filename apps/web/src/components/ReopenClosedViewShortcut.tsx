import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";

import { useThreadActions } from "../hooks/useThreadActions";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useClosedViewStore, type ClosedThread } from "../closedViewStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { resolveShortcutCommand } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { isRightPanelFocused } from "../lib/rightPanelFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import {
  planNextReopen,
  pullRequestsSearchForRestore,
  reopenClosedThread,
  reopenClosedView,
} from "../reopenClosedView";
import {
  PULL_REQUESTS_PANEL_REF,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readThreadShell } from "../state/entities";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentShell } from "../state/shell";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { toastManager } from "./ui/toast";

const isGlobalPullRequests = (ref: ScopedThreadRef) =>
  scopedThreadKey(ref) === scopedThreadKey(PULL_REQUESTS_PANEL_REF);

export function ReopenClosedViewShortcut() {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const target = resolveThreadRouteTarget(params);
  const draft = useComposerDraftStore((state) =>
    target?.kind === "draft" ? state.getDraftSession(target.draftId) : null,
  );
  const threadRef =
    target?.kind === "server"
      ? target.threadRef
      : draft
        ? (draft.promotedTo ?? scopeThreadRef(draft.environmentId, draft.threadId))
        : null;
  const terminalOpen = useTerminalUiStateStore(
    (state) =>
      selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalOpen,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pending = useRef(Promise.resolve());
  const { reopenArchivedThread } = useThreadActions();

  const reopenThread = useEffectEvent(async (entry: ClosedThread & { id: string }) => {
    const ref = entry.threadRef;
    const outcome = await reopenClosedThread({
      isEnvironmentLive: () =>
        appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId)).status === "live",
      readShell: () => readThreadShell(ref),
      unarchive: () => reopenArchivedThread(ref),
      navigate: async () => {
        await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
      },
    });
    if (outcome === "offline" || outcome === "unavailable") {
      useClosedViewStore.getState().defer(entry.id);
      toastManager.add({
        type: "warning",
        title: "暂时打不开这个会话",
        description:
          outcome === "offline"
            ? `「${entry.title}」所在的电脑当前离线，连上后再试一次。`
            : `「${entry.title}」暂时打不开，稍后再试。`,
      });
      return;
    }
    useClosedViewStore.getState().remove(entry.id);
    if (outcome === "gone") {
      toastManager.add({
        type: "warning",
        title: "找不回这个会话",
        description: `「${entry.title}」已被删除，无法重新打开。`,
      });
    }
  });

  const reopenNext = useEffectEvent(async () => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const drafts = useComposerDraftStore.getState();
    const panelsByThread = useRightPanelStore.getState().byThreadKey;
    const { drop, restore } = planNextReopen(useClosedViewStore.getState().entries, (entry) => {
      const ref = entry.threadRef;
      const panel = selectThreadRightPanelState(panelsByThread, ref);
      if (isGlobalPullRequests(ref)) {
        return {
          environmentKnown: true,
          catalogReady: true,
          ownerExists: true,
          sideChatExists: true,
          shellLive: true,
          panel,
        };
      }
      return {
        environmentKnown: catalog.entries.has(ref.environmentId),
        catalogReady: catalog.isReady,
        ownerExists: readThreadShell(ref) !== null || drafts.getDraftThreadByRef(ref) !== null,
        sideChatExists:
          entry.kind !== "panel-tab" ||
          entry.surface.kind !== "side-chat" ||
          readThreadShell(scopeThreadRef(ref.environmentId, entry.surface.threadId)) !== null,
        shellLive:
          appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId)).status === "live",
        panel,
      };
    });
    for (const entry of drop) useClosedViewStore.getState().remove(entry.id);
    if (!restore) {
      const lost = drop.find((entry) => entry.kind === "thread");
      if (lost?.kind === "thread") {
        toastManager.add({
          type: "warning",
          title: "找不回这个会话",
          description: `「${lost.title}」所在的电脑已移除，无法重新打开。`,
        });
      }
      return;
    }
    if (restore.kind === "thread") {
      await reopenThread(restore);
      return;
    }

    const ref = restore.threadRef;
    const globalPullRequests = isGlobalPullRequests(ref);
    const thread = globalPullRequests ? null : readThreadShell(ref);
    const owner = thread ?? drafts.getDraftThreadByRef(ref);
    const project = owner ? readProject(scopeProjectRef(ref.environmentId, owner.projectId)) : null;
    if (!(await reopenClosedView(restore, { workspaceAvailable: project !== null }))) {
      useClosedViewStore.getState().defer(restore.id);
      return;
    }
    useClosedViewStore.getState().remove(restore.id);
    if (globalPullRequests) {
      const selected = selectSelectedRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      await navigate({
        to: "/pull-requests",
        search: (previous) => pullRequestsSearchForRestore(previous, selected),
      });
    } else {
      const draftId = thread === null ? drafts.getDraftIdByRef(ref) : null;
      if (draftId !== null)
        await navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) });
      else await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }
  });

  const enqueueReopen = useEffectEvent(() => {
    pending.current = pending.current
      .then(() => reopenNext())
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: "无法重新打开视图",
          description: error instanceof Error ? error.message : String(error),
        });
      });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown and the desktop menu action for the reopen closed view shortcut
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        isCommandPaletteOpen() ||
        useClosedViewStore.getState().entries.length === 0 ||
        (event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]"))
      )
        return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          rightPanelFocus: isRightPanelFocused(),
          editableFocus: isEditableFocused(event.target),
          modelPickerOpen: isModelPickerOpen(),
        },
      });
      if (command !== "view.reopenClosed") return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) enqueueReopen();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("t3:reopen-closed-view", enqueueReopen);
    const unsubscribe = window.desktopBridge?.onMenuAction((action) => {
      if (action === "view.reopenClosed" && !isCommandPaletteOpen()) enqueueReopen();
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("t3:reopen-closed-view", enqueueReopen);
      unsubscribe?.();
    };
  }, [keybindings, terminalOpen]);

  return null;
}
