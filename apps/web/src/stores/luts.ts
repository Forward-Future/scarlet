import { trackSave } from "../lib/pendingSaves";
import { create } from "zustand";
import type { SavedLut } from "@scarlet/shared";
import { localApi } from "../lib/client";
import { computerApi, sameComputer } from "../lib/computerApi";

interface LutsState {
  /** LUTs the editor saved for every project, newest first. */
  luts: SavedLut[];
  status: "idle" | "loading" | "ready" | "error";
  load(): Promise<void>;
  /** Save a file as a LUT: its bytes, or in the desktop app where it is on disk. */
  add(file: File | { path: string }): Promise<SavedLut>;
  remove(id: string): Promise<void>;
}

export const useLutsStore = create<LutsState>((set, get) => ({
  luts: [],
  status: "idle",
  load: async () => {
    if (get().status === "loading") return;
    set({ status: "loading" });
    const current = sameComputer();
    try {
      const { luts } = await computerApi().luts();
      if (current()) set({ luts, status: "ready" });
    } catch {
      if (current()) set({ status: "error" });
    }
  },
  add: async file => {
    const current = sameComputer();
    // Saved on this computer, which shares it: the link to another one only reads its LUTs.
    const { lut } = await trackSave(localApi().importLut(file));
    if (current()) set(state => ({ luts: [lut, ...state.luts.filter(l => l.id !== lut.id)] }));
    return lut;
  },
  remove: async id => {
    const current = sameComputer();
    await trackSave(localApi().deleteLut(id));
    if (current()) set(state => ({ luts: state.luts.filter(l => l.id !== id) }));
  },
}));

/** How a message names a saved LUT, as picking one from the list writes it. */
export const lutMention = (lut: Pick<SavedLut, "name">) => `"${lut.name}" LUT`;
