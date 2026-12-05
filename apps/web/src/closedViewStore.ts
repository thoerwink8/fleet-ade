import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ChatFileAttachment, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";
import { type RightPanelSurface } from "./rightPanelStore";

export type ClosedPanelTab = {
  kind: "panel-tab";
  threadRef: ScopedThreadRef;
  surface: Exclude<RightPanelSurface, { kind: "terminal" }>;
};

/** A thread the user archived from this client; reopening unarchives it. */
export type ClosedThread = {
  kind: "thread";
  threadRef: ScopedThreadRef;
  title: string;
};

export type ClosedView = ClosedPanelTab | ClosedThread;

export type ClosedViewEntry = ClosedView & { id: string };

interface ClosedViewStoreState {
  entries: ClosedViewEntry[];
  remember: (view: ClosedView) => string;
  defer: (id: string) => void;
  remove: (id: string) => void;
  /** Drops the thread entry once the thread is unarchived some other way. */
  forgetThread: (threadRef: ScopedThreadRef) => void;
}

const sameTarget = (entry: ClosedViewEntry, view: ClosedView): boolean => {
  if (
    entry.kind !== view.kind ||
    scopedThreadKey(entry.threadRef) !== scopedThreadKey(view.threadRef)
  ) {
    return false;
  }
  switch (entry.kind) {
    case "panel-tab":
      return view.kind === "panel-tab" && entry.surface.id === view.surface.id;
    case "thread":
      return true;
  }
};

const isThreadRef = Schema.is(ScopedThreadRef);
const isAttachment = Schema.is(ChatFileAttachment);

const isClosedViewEntry = (entry: unknown): entry is ClosedViewEntry => {
  const view = entry as ClosedViewEntry | null;
  if (!view || typeof view.id !== "string" || !isThreadRef(view.threadRef)) return false;
  if (view.kind === "thread") return typeof view.title === "string";
  if (view.kind !== "panel-tab") return false;
  const surface = view.surface;
  if (!surface || typeof surface.id !== "string") return false;
  switch (surface.kind) {
    case "diff":
    case "files":
    case "pull-requests":
      return surface.id === surface.kind;
    case "file":
      return (
        typeof surface.relativePath === "string" &&
        (surface.revealLine === null || Number.isSafeInteger(surface.revealLine)) &&
        Number.isSafeInteger(surface.revealRequestId) &&
        (surface.attachment === undefined || isAttachment(surface.attachment))
      );
    case "side-chat":
      return typeof surface.threadId === "string" && surface.id === `side-chat:${surface.threadId}`;
    case "pull-request":
      return (
        typeof surface.projectId === "string" &&
        typeof surface.repository === "string" &&
        Number.isSafeInteger(surface.number) &&
        surface.number > 0 &&
        (surface.environmentId === undefined || typeof surface.environmentId === "string") &&
        (surface.host === undefined || typeof surface.host === "string") &&
        (surface.url === undefined || typeof surface.url === "string")
      );
    default:
      return false;
  }
};

/** v2 held only panel tabs, v3 also holds closed threads; v2 entries stay valid, anything unreadable is dropped. */
export function migrateClosedViewState(persisted: unknown): Pick<ClosedViewStoreState, "entries"> {
  const entries = (persisted as Partial<Pick<ClosedViewStoreState, "entries">> | null)?.entries;
  return { entries: Array.isArray(entries) ? entries.filter(isClosedViewEntry) : [] };
}

export const useClosedViewStore = create<ClosedViewStoreState>()(
  persist(
    (set) => ({
      entries: [],
      remember: (view) => {
        const id = randomUUID();
        set((state) => ({
          entries: [
            { ...view, id },
            ...state.entries.filter((entry) => !sameTarget(entry, view)),
          ].slice(0, 20),
        }));
        return id;
      },
      defer: (id) =>
        set((state) => {
          const entry = state.entries.find((entry) => entry.id === id);
          return entry
            ? { entries: [...state.entries.filter((entry) => entry.id !== id), entry] }
            : state;
        }),
      remove: (id) =>
        set((state) => ({ entries: state.entries.filter((entry) => entry.id !== id) })),
      forgetThread: (threadRef) =>
        set((state) => ({
          entries: state.entries.filter(
            (entry) =>
              entry.kind !== "thread" ||
              scopedThreadKey(entry.threadRef) !== scopedThreadKey(threadRef),
          ),
        })),
    }),
    {
      name: "t3code:closed-views:v2",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 3,
      migrate: migrateClosedViewState,
      partialize: ({ entries }) => ({ entries }),
    },
  ),
);
