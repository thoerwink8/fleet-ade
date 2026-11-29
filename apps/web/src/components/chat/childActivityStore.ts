import { create } from "zustand";

interface ChildActivityState {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}

export const useChildActivityStore = create<ChildActivityState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

export function openChildActivity(): void {
  useChildActivityStore.getState().setOpen(true);
}
