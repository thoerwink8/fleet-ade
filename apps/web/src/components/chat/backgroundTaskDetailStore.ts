import { create } from "zustand";

/**
 * The one open 后台任务 detail pane. Whether a row is selected, whether the column is open and
 * whether the chat lane makes room all read this single value; nothing else keeps a copy.
 */
interface BackgroundTaskDetailState {
  readonly open: { readonly threadKey: string; readonly rowId: string } | null;
  /**
   * A request to bring the 后台任务 section into view and give it focus, made by the header
   * count. The section answers it when it is on screen, and may mount only after the request
   * (the drawer opens first), so the request waits here until something takes it.
   */
  readonly reveal: string | null;
  /** Opens `rowId`; a second call for the row that is open closes it. */
  readonly toggle: (threadKey: string, rowId: string) => void;
  /** Closes the pane when it belongs to `threadKey` (or any thread when omitted). */
  readonly close: (threadKey?: string) => void;
  readonly requestReveal: (threadKey: string) => void;
  /** Takes the request for `threadKey`; false when there was none. */
  readonly takeReveal: (threadKey: string) => boolean;
}

export const useBackgroundTaskDetailStore = create<BackgroundTaskDetailState>()((set, get) => ({
  open: null,
  reveal: null,
  toggle: (threadKey, rowId) =>
    set((state) =>
      state.open?.threadKey === threadKey && state.open.rowId === rowId
        ? { open: null }
        : { open: { threadKey, rowId } },
    ),
  close: (threadKey) =>
    set((state) =>
      state.open === null || (threadKey !== undefined && state.open.threadKey !== threadKey)
        ? state
        : { open: null },
    ),
  requestReveal: (threadKey) => set({ reveal: threadKey }),
  takeReveal: (threadKey) => {
    if (get().reveal !== threadKey) return false;
    set({ reveal: null });
    return true;
  },
}));

export function selectOpenDetailRow(threadKey: string) {
  return (state: BackgroundTaskDetailState): string | null =>
    state.open?.threadKey === threadKey ? state.open.rowId : null;
}
