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
  /** Set when the user opens a row; the detail that mounts for it takes the focus once. */
  readonly focusDetail: boolean;
  /** Opens `rowId`; a second call for the row that is open closes it. */
  readonly toggle: (threadKey: string, rowId: string) => void;
  /** Closes the pane when it belongs to `threadKey` (or any thread when omitted). */
  readonly close: (threadKey?: string) => void;
  readonly requestReveal: (threadKey: string) => void;
  /** Takes the request for `threadKey`; false when there was none. */
  readonly takeReveal: (threadKey: string) => boolean;
  /** Drops whatever request is waiting, whichever thread it was for. */
  readonly clearReveal: () => void;
  /** True once after a row was opened by the user; a remount for a resize gets false. */
  readonly takeDetailFocus: () => boolean;
}

export const useBackgroundTaskDetailStore = create<BackgroundTaskDetailState>()((set, get) => ({
  open: null,
  reveal: null,
  focusDetail: false,
  toggle: (threadKey, rowId) =>
    set((state) =>
      state.open?.threadKey === threadKey && state.open.rowId === rowId
        ? { open: null, focusDetail: false }
        : { open: { threadKey, rowId }, focusDetail: true },
    ),
  close: (threadKey) =>
    set((state) =>
      state.open === null || (threadKey !== undefined && state.open.threadKey !== threadKey)
        ? state
        : { open: null, focusDetail: false },
    ),
  requestReveal: (threadKey) => set({ reveal: threadKey }),
  takeReveal: (threadKey) => {
    if (get().reveal !== threadKey) return false;
    set({ reveal: null });
    return true;
  },
  clearReveal: () => set({ reveal: null }),
  takeDetailFocus: () => {
    if (!get().focusDetail) return false;
    set({ focusDetail: false });
    return true;
  },
}));

export function selectOpenDetailRow(threadKey: string) {
  return (state: BackgroundTaskDetailState): string | null =>
    state.open?.threadKey === threadKey ? state.open.rowId : null;
}
