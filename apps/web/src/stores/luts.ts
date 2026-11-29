import { create } from "zustand";
import type { SavedLut } from "@scarlet/shared";
import { api } from "../lib/client";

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
    try {
      set({ luts: (await api.luts()).luts, status: "ready" });
    } catch {
      set({ status: "error" });
    }
  },
  add: async file => {
    const { lut } = await api.importLut(file);
    set(state => ({ luts: [lut, ...state.luts.filter(l => l.id !== lut.id)] }));
    return lut;
  },
  remove: async id => {
    await api.deleteLut(id);
    set(state => ({ luts: state.luts.filter(l => l.id !== id) }));
  },
}));

/** How a message names a saved LUT, as picking one from the list writes it. */
export const lutMention = (lut: Pick<SavedLut, "name">) => `"${lut.name}" LUT`;
