import { create } from "zustand";

/** The next timeline drag picks a range for this draft. Only a completed selection belongs in saved drafts. */
export const useRangePicker = create<{ active: boolean; begin(): void; cancel(): void }>(set => ({
  active: false,
  begin: () => set({ active: true }),
  cancel: () => set({ active: false }),
}));
