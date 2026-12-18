import { trackSave } from "../lib/pendingSaves";
import { create } from "zustand";
import {
  styleGuideCommands,
  styleGuideMentions,
  type CreateStyleGuideRequest,
  type StyleGuideRecord,
  type UpdateStyleGuideRequest,
} from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { computerApi, sameComputer } from "../lib/computerApi";
import { changedDuringLoad } from "./changedDuringLoad";

interface StyleGuidesState {
  styleGuides: StyleGuideRecord[];
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  load(): Promise<void>;
  apply(guide: StyleGuideRecord): void;
  removeLocal(id: string): void;
  create(body: CreateStyleGuideRequest): Promise<StyleGuideRecord>;
  update(id: string, body: UpdateStyleGuideRequest): Promise<StyleGuideRecord>;
  remove(id: string): Promise<void>;
}

const sortGuides = (list: StyleGuideRecord[]) =>
  [...list].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));

export { styleGuideCommands, styleGuideMentions };

/** Resolve known @style-name mentions in a message draft. Unknown @handles stay plain text. */
export async function commandStyleGuideIds(draft: string): Promise<string[] | undefined> {
  const names = styleGuideMentions(draft);
  if (!names.length) return;
  const store = useStyleGuidesStore.getState();
  // A read under way is waited for, and one that failed is tried again: a guide named isn't left off unsaid.
  if (store.status !== "ready") await store.load();
  const { styleGuides, error } = useStyleGuidesStore.getState();
  if (error) throw new Error(error);
  const byName = new Map(styleGuides.map(g => [g.name.toLowerCase(), g.id]));
  const ids = names.flatMap(name => {
    const id = byName.get(name);
    return id ? [id] : [];
  });
  return ids.length ? [...new Set(ids)] : undefined;
}

let loading: { job: Promise<void>; current(): boolean } | undefined;
const changes = changedDuringLoad<StyleGuideRecord>();

export const useStyleGuidesStore = create<StyleGuidesState>((set, get) => ({
  styleGuides: [],
  status: "idle",
  error: null,
  load() {
    if (loading?.current()) return loading.job;
    set({ status: "loading", error: null });
    const read = changes.begin();
    const current = sameComputer();
    const job = computerApi().styleGuides()
      .then(({ styleGuides }) => { if (current()) set({ styleGuides: sortGuides(read.merge(styleGuides)), status: "ready", error: null }); })
      .catch(err => { if (current()) set({ status: "error", error: errorMessage(err) }); })
      .finally(() => { if (loading?.job === job) loading = undefined; read.end(); });
    loading = { job, current };
    return job;
  },
  apply(guide) {
    changes.set(guide.id, guide);
    const rest = get().styleGuides
      .filter(g => g.id !== guide.id)
      .map(g => (guide.isDefault && g.isDefault ? { ...g, isDefault: false } : g));
    set({ styleGuides: sortGuides([...rest, guide]) });
  },
  removeLocal(id) {
    changes.set(id, null);
    set({ styleGuides: get().styleGuides.filter(g => g.id !== id) });
  },
  async create(body) {
    const current = sameComputer();
    const { styleGuide } = await trackSave(computerApi().createStyleGuide(body));
    if (current()) get().apply(styleGuide);
    return styleGuide;
  },
  async update(id, body) {
    const current = sameComputer();
    const prev = get().styleGuides;
    const existing = prev.find(g => g.id === id);
    if (existing) {
      const { captionStyle, colorLook, ...rest } = body;
      const next: StyleGuideRecord = {
        ...existing,
        ...rest,
        isDefault: body.isDefault ?? existing.isDefault,
      };
      if (colorLook === null) delete next.colorLook;
      else if (colorLook !== undefined) next.colorLook = colorLook;
      if (captionStyle === null) delete next.captionStyle;
      else if (captionStyle !== undefined) next.captionStyle = captionStyle;
      get().apply(next);
    }
    const shown = get().styleGuides;
    try {
      const { styleGuide } = await trackSave(computerApi().updateStyleGuide(id, body));
      if (current()) get().apply(styleGuide);
      return styleGuide;
    } catch (err) {
      // Put back only what this change touched: its style, and the default it took over. Whatever was saved, made or
      // deleted while it was out stays, a newer copy of either one too.
      if (current()) for (const touched of get().styleGuides.filter(g => shown.includes(g) && !prev.includes(g))) {
        get().apply(prev.find(g => g.id === touched.id)!);
      }
      throw err;
    }
  },
  async remove(id) {
    const current = sameComputer();
    await trackSave(computerApi().deleteStyleGuide(id));
    if (current()) get().removeLocal(id);
  },
}));
