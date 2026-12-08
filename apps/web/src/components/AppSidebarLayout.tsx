import { watchWindowControl } from "../rpc/windowControl";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import {
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useLocation, useRouter, type AnyRouter } from "@tanstack/react-router";

import {
  focusWorkspaceMainContent,
  moveWorkspaceFocus,
  queueWorkspaceFocusFromPalette,
  workspaceAreaProps,
} from "../lib/workspaceFocus";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { isElectron } from "../env";
import { isThreadWindow } from "../threadWindow";
import {
  releaseThreadUndoShortcut,
  threadUndoClaimsShortcut,
  undoLatestThreadAction,
} from "../hooks/showThreadUndoNotice";
import { getLocalStorageItem, removeLocalStorageItem } from "../hooks/useLocalStorage";
import {
  isRichTextBoldShortcut,
  isSidebarToggleShortcut,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../keybindings";
import { useVisibleShortcutLabel } from "../hooks/useKeyboardShortcutHints";
import { isEditableFocused } from "../lib/editableFocus";
import { isRightPanelFocused } from "../lib/rightPanelFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { cn, isMacPlatform } from "../lib/utils";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useEnvironmentIdentificationMode } from "../hooks/useSettings";
import { BackgroundThreadAnnouncer } from "./BackgroundThreadAnnouncer";
import { ThreadRequestCards } from "./ThreadRequestCards";
import { HistorySwipeNavigation } from "./HistorySwipeNavigation";
import ThreadSidebar from "./Sidebar";
import { SidebarBrandWidthProbe } from "./sidebar/SidebarChrome";
import { isAppModalPage } from "./sidebar/mainAppLocation";
import type { SidebarRouteReveal } from "./sidebar/routeReveal";
import { useSidebarStageBackdropVariant } from "./SidebarStageBackdrop";
import {
  clampThreadSidebarWidth,
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_MAIN_CONTENT_MIN_WIDTH,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "./threadSidebarWidth";
import {
  Sidebar,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
  useSidebarVisibility,
} from "./ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { dispatchMenuAction, registerCommands, registerMenuAction } from "../shortcuts/dispatcher";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { environmentCatalog } from "../connection/catalog";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { readThreadShell } from "../state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = "var(--desktop-window-controls-inset, 90px)";

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

// Cache the synchronous fullscreen IPC read until subscription.
let windowFullscreenSnapshot: boolean | null = null;

function macosDesktopBridge() {
  if (!isElectron || !isMacPlatform(navigator.platform)) return null;
  return window.desktopBridge ?? null;
}

function subscribeToWindowFullscreen(onChange: () => void): () => void {
  const bridge = macosDesktopBridge();
  if (
    typeof bridge?.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    windowFullscreenSnapshot = fullscreen;
    onChange();
  });
  // The window may have changed state between the first render and this subscription.
  windowFullscreenSnapshot = bridge.getWindowFullscreenState();
  return () => {
    unsubscribe();
    windowFullscreenSnapshot = null;
  };
}

function readWindowFullscreen(): boolean {
  if (windowFullscreenSnapshot === null) {
    const getWindowFullscreenState = macosDesktopBridge()?.getWindowFullscreenState;
    windowFullscreenSnapshot =
      typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  }
  return windowFullscreenSnapshot;
}

function readInitialThreadSidebarWidth(): number {
  try {
    return resolveInitialThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite),
      window.innerWidth,
    );
  } catch (error) {
    console.error("Could not read persisted thread sidebar width.", error);
    return resolveInitialThreadSidebarWidth(null, window.innerWidth);
  }
}

function readUsagePageOpen(router: AnyRouter) {
  return router.state.location.pathname === "/usage";
}

function isKeybindingCaptureTarget(event: KeyboardEvent) {
  return event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]");
}

function readRoutePanelsOpen(router: AnyRouter) {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (!routeThreadRef) return { terminalOpen: false };
  return {
    terminalOpen: selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      routeThreadRef,
    ).terminalOpen,
  };
}

export function registerNavigationHistoryCommands(router: AnyRouter): () => void {
  return registerCommands(
    {
      "navigation.back": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.back();
      },
      "navigation.forward": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.forward();
      },
    },
    {
      when: (event) => !isKeybindingCaptureTarget(event),
      context: () => ({
        ...readRoutePanelsOpen(router),
        usagePageOpen: readUsagePageOpen(router),
      }),
    },
  );
}

// Capture phase, so F6 also leaves widgets that swallow keys, such as the terminal.
function registerWorkspaceFocusCommands(router: AnyRouter): () => void {
  const move = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    // Inside a dialog the move is refused, but the key is still consumed.
    event.preventDefault();
    event.stopPropagation();
    dispatchMenuAction(
      direction === 1 ? "workspace.focusNext" : "workspace.focusPrevious",
      "shortcut",
    );
  };
  const disposers = [
    registerCommands(
      { "workspace.focusNext": move(1), "workspace.focusPrevious": move(-1) },
      {
        capture: true,
        when: (event) => !isKeybindingCaptureTarget(event),
        context: () => readRoutePanelsOpen(router),
      },
    ),
    // A focused desktop browser forwards the keys; its renderer focus is stale.
    ...([1, -1] as const).map((direction) =>
      registerMenuAction(
        direction === 1 ? "workspace.focusNext" : "workspace.focusPrevious",
        (source) => {
          if (source === "palette") queueWorkspaceFocusFromPalette(direction);
          else moveWorkspaceFocus(direction, source === "menu" ? "panel" : undefined);
        },
      ),
    ),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

// Escape leaves the pull requests page when no scope (a selection, a dialog,
// a drag) claimed it, so it observes after every other scope.
function registerPullRequestsEscapeCommand(router: AnyRouter): () => void {
  return registerCommands(
    {},
    {
      observe: (event, consumed) => {
        if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
        if (router.state.location.pathname !== "/pull-requests") return;
        event.preventDefault();
        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) activeElement.blur();
        if (router.state.location.state.__TSR_index !== 0) {
          window.history.back();
          return;
        }
        void router.navigate({ to: "/" });
      },
    },
  );
}

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

// A held key undoes once. Module state: undoing an archive navigates, and the
// hold must survive whatever that re-renders.
let heldUndoKey: string | null = null;

// Undoes the thread actions in the sidebar's notice. Settings and Usage own
// mod+z while open. Captured so mod+z reaches it before the composer's own
// undo handler consumes the key.
function registerThreadUndoCommands(router: AnyRouter): () => void {
  const threadSidebarShown = () => !isAppModalPage(router.state.location.pathname);
  const unregister = registerCommands(
    {},
    {
      capture: true,
      when: threadSidebarShown,
      onKeyDown: (event) => {
        // Cancel a held key's repeats so they cannot fall through to the
        // editor's own undo, even after the last notice is gone.
        if (event.repeat) {
          if (event.code !== heldUndoKey) return false;
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        // A modifier tapped mid-hold leaves the held key repeating.
        if (!MODIFIER_KEYS.has(event.key)) heldUndoKey = null;
        const command = resolveShortcutCommand(
          event,
          appAtomRegistry.get(primaryServerKeybindingsAtom),
          {
            context: {
              terminalFocus: isTerminalFocused(),
              rightPanelFocus: isRightPanelFocused(),
              ...readRoutePanelsOpen(router),
              // The undo toast stays visible even when the sidebar is collapsed.
              editableFocus: isEditableFocused(event.target) && !threadUndoClaimsShortcut(),
              modelPickerOpen: isModelPickerOpen(),
            },
          },
        );
        if (command !== "thread.undo") {
          if (!MODIFIER_KEYS.has(event.key)) releaseThreadUndoShortcut();
          return false;
        }
        if (isCommandPaletteOpen() || isModelPickerOpen()) return false;
        if (!undoLatestThreadAction()) return false;
        heldUndoKey = event.code;
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    },
  );
  // Pastes from a menu, dictation and drops edit text without a keypress.
  const onInput = () => {
    if (threadSidebarShown()) releaseThreadUndoShortcut();
  };
  window.addEventListener("input", onInput, true);
  return () => {
    unregister();
    window.removeEventListener("input", onInput, true);
  };
}

/** Keyboard and menu commands that live as long as the app shell. */
function registerAppShellCommands(router: AnyRouter): () => void {
  const disposers = [
    registerThreadUndoCommands(router),
    registerNavigationHistoryCommands(router),
    registerWorkspaceFocusCommands(router),
    registerPullRequestsEscapeCommand(router),
    registerMenuAction("open-settings", (source, section) => {
      if (section) {
        return router.navigate({ to: `/settings/${section}` });
      }
      if (source === "palette" || !/^\/settings(\/|$)/.test(router.state.location.pathname))
        return router.navigate({ to: "/settings" });
    }),
    registerMenuAction("thread.open", (_source, section, params) => {
      const threadId = params?.thread;
      if (!threadId) return;
      const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      const enabled = [...enabledEnvironmentIds(catalog)];
      const environmentId =
        params?.environment !== undefined
          ? (params.environment as EnvironmentId)
          : enabled.length === 1
            ? enabled[0]
            : undefined;
      if (environmentId === undefined || !enabled.includes(environmentId)) return;
      // Only a thread this window already lists: a made-up id would open a not-found page.
      if (readThreadShell(scopeThreadRef(environmentId, threadId as ThreadId)) === null) return;
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({
          environmentId,
          threadId: threadId as ThreadId,
        }),
      });
      return true;
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

function SidebarControl({ showSidebar }: { readonly showSidebar: boolean }) {
  const router = useRouter();
  const usagePageOpen = useLocation({ select: (location) => location.pathname === "/usage" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { toggleSidebar, isMobile, openMobile } = useSidebar();
  const isSidebarVisible = useSidebarVisibility();
  const readSidebar = useEffectEvent(() => showSidebar && isSidebarVisible);
  const controlEnvironmentId = usePrimaryEnvironmentId();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe this window to its primary server connection
  useEffect(() => {
    // A window that shows one thread takes no remote commands: they steer the main window's routes.
    if (controlEnvironmentId && !isThreadWindow) {
      return watchWindowControl(controlEnvironmentId, router, readSidebar);
    }
  }, [controlEnvironmentId, router]);
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const stageBackdropVariant = useSidebarStageBackdropVariant(environmentIdentificationMode);
  const shortcutLabel = useVisibleShortcutLabel(
    shortcutLabelForCommand(keybindings, "sidebar.toggle", {
      context: { usagePageOpen },
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener that toggles the sidebar on its shortcut
  useEffect(() => {
    // A hidden sidebar would still save the toggle, so the shortcut does nothing without one.
    if (!showSidebar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      if (
        isRichTextBoldShortcut(event, window.getSelection()) &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]')
      ) {
        // The rich-text composer claims Mod+B only to bold selected text;
        // the toggle stays available everywhere else.
        return;
      }
      if (
        !isSidebarToggleShortcut(event, keybindings, {
          context: { terminalFocus: isTerminalFocused(), usagePageOpen },
        })
      )
        return;

      event.preventDefault();
      event.stopPropagation();
      dispatchMenuAction("sidebar.toggle", "shortcut");
    };

    window.addEventListener("keydown", onKeyDown, true);
    const unregisterSidebarToggle = registerMenuAction("sidebar.toggle", toggleSidebar);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterSidebarToggle();
    };
  }, [keybindings, showSidebar, toggleSidebar, usagePageOpen]);

  // The control lives as long as the shell, so it carries the shell's commands. Created
  // once so re-renders never re-register them.
  const [appShellCommandsRef] = useState(
    () => (node: HTMLDivElement | null) =>
      node === null ? undefined : registerAppShellCommands(router),
  );

  return (
    <div
      ref={appShellCommandsRef}
      className={cn(
        "pointer-events-none fixed left-[var(--workspace-controls-left)] top-[var(--workspace-controls-top)] z-50 ml-px flex h-[var(--workspace-topbar-height)] items-center",
        isMobile && openMobile && "hidden",
      )}
      data-sidebar-control=""
    >
      {showSidebar ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarTrigger
                variant={isSidebarVisible && stageBackdropVariant ? "media-navigation" : "ghost"}
                touchTarget="compact"
                className={cn(
                  "pointer-events-auto",
                  isSidebarVisible && stageBackdropVariant && "relative top-auto translate-y-0",
                )}
                aria-label="切换主侧边栏"
              />
            }
          />
          <TooltipPopup side="bottom">
            切换主侧边栏{shortcutLabel ? ` (${shortcutLabel})` : ""}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function AppSidebarLayout({
  children,
  showSidebar = true,
}: {
  children: ReactNode;
  showSidebar?: boolean;
}) {
  const sidebarArea = workspaceAreaProps("sidebar", 0, "Threads");
  const [sidebarRouteReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  const isMacosDesktop = isElectron && isMacPlatform(navigator.platform);
  const [sidebarWidth, setSidebarWidth] = useState(readInitialThreadSidebarWidth);
  // A clamped drag may not change width, so viewport changes need a separate subscription.
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const [brandWidth, setBrandWidth] = useState(0);
  const sidebarMinimumWidth = resolveThreadSidebarMinimumWidth(brandWidth);
  const sidebarMaximumWidth = resolveThreadSidebarMaximumWidth(viewportWidth, sidebarMinimumWidth);
  const resetSidebarWidth = () => {
    try {
      removeLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    } catch (error) {
      console.error("Could not clear persisted thread sidebar width.", error);
    }
    setSidebarWidth(resolveInitialThreadSidebarWidth(null, viewportWidth));
  };
  const isWindowFullscreen = useSyncExternalStore(
    subscribeToWindowFullscreen,
    readWindowFullscreen,
  );
  const windowControlsInsetStyle = (
    isMacosDesktop && !isWindowFullscreen
      ? { "--workspace-controls-left": MACOS_TRAFFIC_LIGHTS_LEFT_INSET }
      : {}
  ) as CSSProperties;
  const sidebarProviderStyle = {
    "--sidebar-width": `${clampThreadSidebarWidth(sidebarWidth, sidebarMinimumWidth, sidebarMaximumWidth)}px`,
    ...windowControlsInsetStyle,
  } as CSSProperties;

  return (
    <SidebarProvider
      className="h-dvh! min-h-0!"
      storageKey="chat_thread_sidebar_open"
      style={sidebarProviderStyle}
    >
      <a
        href="#main-content"
        data-skip-to-main=""
        onClick={(event) => {
          event.preventDefault();
          focusWorkspaceMainContent();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:inline-flex focus:h-8 focus:items-center focus:rounded-md focus:border focus:border-border focus:bg-popover focus:px-3 focus:text-ui focus:font-medium focus:text-popover-foreground focus:shadow-md focus:outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
      >
        跳到主内容
      </a>
      <SidebarControl showSidebar={showSidebar} />
      {showSidebar ? (
        <>
          <SidebarBrandWidthProbe isElectron={isElectron} onWidthChange={setBrandWidth} />
          <Sidebar
            side="left"
            collapsible="offcanvas"
            data-app-sidebar=""
            {...sidebarArea}
            role="navigation"
            aria-label="会话"
            resizable={{
              maxWidth: sidebarMaximumWidth,
              minWidth: sidebarMinimumWidth,
              shouldAcceptWidth: ({ currentWidth, nextWidth, wrapper }) =>
                nextWidth <= currentWidth ||
                wrapper.clientWidth - nextWidth >= THREAD_MAIN_CONTENT_MIN_WIDTH,
              storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
              onResize: setSidebarWidth,
            }}
            style={windowControlsInsetStyle}
          >
            <ThreadSidebar routeReveal={sidebarRouteReveal} />
            <SidebarRail onDoubleClick={resetSidebarWidth} />
          </Sidebar>
        </>
      ) : null}
      {children}
      <BackgroundThreadAnnouncer />
      <ThreadRequestCards />
      {isElectron ? <HistorySwipeNavigation /> : null}
    </SidebarProvider>
  );
}
