import { create } from "zustand";
import { PictureMarks, PictureMarkKind, type PictureMark } from "@scarlet/shared";
import { ProjectSettings } from "@scarlet/timeline";
import { draftsByComputer, readDraftParts, saveDraftParts } from "./draftParts";
import { appLog } from "../lib/appLog";

/** The frame the editor marked: where it is in the video, and their marks on it, in fractions of the frame. */
export interface MarkedFrame {
  time: number;
  /** The timeline version the frame is on, or none for a source file. */
  version?: string;
  /** The source file the frame is from, when the player shows one. */
  mediaId?: string;
  /** Where the picture of that frame is, as the engine draws it, for its copy by the message box and the one sent. */
  picture?: string;
  /** The resolution and frame rate of this version, so its frame can be retrieved again after quitting. */
  format?: Pick<ProjectSettings, "width" | "height" | "fps">;
  /** The comparison that can reopen this version when another side is on screen. */
  review?: { bookmark: string; side: "before" | "after" };
  marks: PictureMark[];
}

interface PictureMarksState {
  /** The draft key whose picture takes marks now, or none. */
  marking: string | null;
  tool: PictureMarkKind;
  /** By draft key: the marked frame the next message carries, as files dropped on the box do. */
  byProject: Record<string, MarkedFrame | undefined>;
  /** By draft key: the frame's marks as they were before each mark drawn or moved, for Undo to go back to. */
  past: Record<string, PictureMark[][] | undefined>;
  /**
   * Start marking this frame. Marks already made on another frame of the same video stay theirs: the editor goes back
   * to that frame. Marks made on another video are replaced.
   */
  start(draftKey: string, at: Omit<MarkedFrame, "marks">): MarkedFrame;
  /** `via` is what ended it, for the log: a key, playing on, a seek away, another video, leaving the page. */
  stop(via?: string): void;
  setTool(tool: PictureMarkKind): void;
  add(draftKey: string, mark: PictureMark): void;
  replace(draftKey: string, index: number, mark: PictureMark): void;
  /** Take back the last mark drawn, or put a moved mark back where it was. */
  undo(draftKey: string): void;
  /** Take every mark off, and the frame with them. */
  clear(draftKey: string): void;
  /** Take a draft's marked frame to another draft, with the message it is on. A message carries one, so a draft that has its own keeps that. */
  move(from: string, to: string): void;
}

const savedFrame = PictureMarks.omit({ attachmentId: true }).extend({
  format: ProjectSettings.pick({ width: true, height: true, fps: true }).optional(),
});

function savedMarks() {
  const byProject: PictureMarksState["byProject"] = {};
  for (const [id, raw] of Object.entries(readDraftParts("marks"))) {
    const frame = savedFrame.safeParse(raw);
    if (!frame.success || !(frame.data.mediaId || (frame.data.version && frame.data.format))) continue;
    const review = (raw as Partial<MarkedFrame>).review;
    byProject[id] = { ...frame.data, ...(review && typeof review.bookmark === "string" && (review.side === "before" || review.side === "after")
      && { review: { bookmark: review.bookmark, side: review.side } }) };
  }
  return byProject;
}

export const usePictureMarksStore = create<PictureMarksState>((set, get) => ({
  marking: null,
  tool: PictureMarkKind.safeParse(readDraftParts("tool").tool).data ?? "draw",
  byProject: savedMarks(),
  past: {},
  start: (draftKey, at) => {
    const held = get().byProject[draftKey];
    const frame = held?.marks.length && held.version === at.version && held.mediaId === at.mediaId ? held : { ...at, marks: [] };
    set(state => ({ marking: draftKey, byProject: { ...state.byProject, [draftKey]: frame },
      ...(frame !== held && { past: { ...state.past, [draftKey]: undefined } }) }));
    appLog("marks", "start", { frame: frame.time, count: frame.marks.length });
    return frame;
  },
  stop: via => {
    const { marking, byProject } = get();
    if (!marking) return;
    // A frame left with nothing on it goes with the marking.
    const left = byProject[marking];
    appLog("marks", "end", { via, count: left?.marks.length ?? 0 });
    set({ marking: null, ...(left && !left.marks.length && { byProject: { ...byProject, [marking]: undefined } }) });
  },
  setTool: tool => set({ tool }),
  add: (draftKey, mark) => set(state => {
    const frame = state.byProject[draftKey];
    if (!frame || frame.marks.length >= MAX_MARKS) return {};
    return { byProject: { ...state.byProject, [draftKey]: { ...frame, marks: [...frame.marks, mark] } },
      past: { ...state.past, [draftKey]: [...state.past[draftKey] ?? [], frame.marks] } };
  }),
  replace: (draftKey, index, mark) => set(state => {
    const frame = state.byProject[draftKey];
    if (!frame || index < 0 || index >= frame.marks.length) return {};
    const marks = frame.marks.slice();
    marks[index] = mark;
    return { byProject: { ...state.byProject, [draftKey]: { ...frame, marks } },
      past: { ...state.past, [draftKey]: [...state.past[draftKey] ?? [], frame.marks] } };
  }),
  undo: draftKey => set(state => {
    const frame = state.byProject[draftKey];
    // The marks as they were before the last one drawn or moved; with nothing remembered, the last mark comes off.
    const past = state.past[draftKey] ?? [];
    if (!frame || (!frame.marks.length && !past.length)) return {};
    return { byProject: { ...state.byProject, [draftKey]: { ...frame, marks: past.at(-1) ?? frame.marks.slice(0, -1) } },
      past: { ...state.past, [draftKey]: past.slice(0, -1) } };
  }),
  clear: draftKey => set(state => ({
    marking: state.marking === draftKey ? null : state.marking,
    byProject: { ...state.byProject, [draftKey]: undefined },
    past: { ...state.past, [draftKey]: undefined },
  })),
  move: (from, to) => set(state => {
    const frame = state.byProject[from];
    if (from === to || !frame?.marks.length || state.byProject[to]?.marks.length) return {};
    return { byProject: { ...state.byProject, [from]: undefined, [to]: frame },
      past: { ...state.past, [from]: undefined, [to]: state.past[from] } };
  }),
}));

/** How many marks one frame takes, as the engine takes them. */
const MAX_MARKS = 20;

// A drawing is a draft. Active drawing mode and its undo history belong to this session.
usePictureMarksStore.subscribe((state, previous) => {
  if (state.tool !== previous.tool) saveDraftParts("tool", { tool: state.tool });
  if (state.byProject === previous.byProject) return;
  const saved: Record<string, Omit<MarkedFrame, "picture">> = {};
  for (const [id, frame] of Object.entries(state.byProject)) {
    if (!frame?.marks.length) continue;
    const { time, version, mediaId, format, review, marks } = frame;
    saved[id] = { time, version, mediaId, format, review, marks };
  }
  saveDraftParts("marks", saved);
});
draftsByComputer<Pick<PictureMarksState, "byProject" | "past">>({
  now: () => {
    const { byProject, past } = usePictureMarksStore.getState();
    return { byProject, past };
  },
  show: left => usePictureMarksStore.setState({ marking: null, ...(left ?? { byProject: savedMarks(), past: {} }) }),
});
