import { create } from "zustand";

/**
 * The one open 后台任务 detail pane. Whether a row is selected, whether the column is open and
 * whether the chat lane makes room all read this single value; nothing else keeps a copy.
 */
interface BackgroundTaskDetailState {
  readonly open: { readonly threadKey: string; readonly rowId: string } | null;
  /** Opens `rowId`; a second call for the row that is open closes it. */
  readonly toggle: (threadKey: string, rowId: string) => void;
  /** Closes the pane when it belongs to `threadKey` (or any thread when omitted). */
  readonly close: (threadKey?: string) => void;
}

export const useBackgroundTaskDetailStore = create<BackgroundTaskDetailState>()((set) => ({
  open: null,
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
}));

export function selectOpenDetailRow(threadKey: string) {
  return (state: BackgroundTaskDetailState): string | null =>
    state.open?.threadKey === threadKey ? state.open.rowId : null;
}
