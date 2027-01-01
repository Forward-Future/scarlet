// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, makeTrack, splitJoinOps, timelineFromKeepRanges, type Change, type MediaAsset, type TimeRange, type Timeline, type Transcript } from "@scarlet/timeline";
import { ScarletApiError, type Task, type ThreadEdit } from "@scarlet/shared";
import type { CutAdjustOptions } from "../../components/review/TimelineCutTrim";
import { TimelineScrubber } from "../../components/review/TimelineScrubber";
import type { Call } from "../../lib/passCalls";
import type { Thread } from "../../lib/threads";
import { player } from "../../lib/player";
import { api } from "../../lib/client";
import { beginPendingUndo, hasPendingUndo, recordUndo, undoLast, useUndoStore } from "../../lib/undo";
import { ENGINE_UNREACHABLE } from "../../lib/requestError";
import { useProjectStore, type ProjectData } from "../../stores/project";
import type { AppliedCutSide } from "./useAppliedCut";
import type { Listening } from "./types";
import { useCutAdjust } from "./useCutAdjust";

/** The words the transcript window has for what's shown: the editor's recording, read in source time. */
let transcripts: Transcript[] = [];
vi.mock("../../components/transcript/useTranscriptWindow", () => ({ useTranscriptWindow: () => ({ transcripts }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FPS = 30;
const PAD = 1 / FPS;
const withClips = (version: string, extra: Timeline["tracks"] = []): Timeline => {
  const base = emptyTimeline("prj_test");
  return { ...base, version, tracks: [...base.tracks.map(t => t.kind === "video" ? { ...t, clips: [makeMediaClip("med_a", 0, 200, 0, { id: "clip_a" })] } : t), ...extra] };
};
/** The recording whole, before the cut. */
const before = withClips("v1");
/** The working cut: 50–52 s taken out. */
const working: Timeline = { ...applyOps(before, [{ op: "rippleDelete", start: 50, end: 52 }]), version: "v2" };
/** The whole recording with a caption over 10–14 s. */
const captioned = withClips("v3", [{ ...makeTrack("caption", "Captions", "c1"), clips: [{ id: "cap_1", kind: "caption", timelineIn: 10, timelineOut: 14, text: "Hello there", enabled: true }] } as Timeline["tracks"][number]]);

const word = (text: string, start: number, end: number) => ({ text, start, end });
const transcript: Transcript = {
  id: "tr_a", mediaId: "med_a",
  segments: [{ id: "s1", start: 9, end: 53, text: "", words: [
    word("hello", 9.9, 10.3), word("there", 13.6, 14), word("so", 48, 48.4), word("the", 48.5, 48.9),
    word("um", 50.1, 50.4), word("well", 50.6, 50.9), word("you", 51, 51.3), word("know", 51.4, 51.7), word("right", 51.8, 51.95), word("anyway", 52.2, 52.6),
  ] }],
};

const appliedEdit: ThreadEdit = {
  changeId: "chg_cut", spot: 0, label: "Trimmed the pause", range: { start: 50, end: 50 }, at: 50, previous: [],
  beforeCut: { version: "v1", removed: { start: 50, end: 52 } },
} as ThreadEdit;
const captionEdit = { changeId: "chg_cap", spot: 1, label: "Opening caption", range: { start: 10, end: 14 }, kind: "text", previous: [] } as unknown as ThreadEdit;
const thread = { id: "thr_1" } as Thread;

type Inputs = Parameters<typeof useCutAdjust>[0];
let adjust: CutAdjustOptions | undefined;
let container: HTMLDivElement;
let root: Root;

function Harness(props: Partial<Inputs>) {
  adjust = useCutAdjust({
    projectId: "prj_test", head: "v2", timeline: working, media: [], fps: FPS,
    otherCuts: [], stagedAround: [], setCutSide: () => {}, onAppliedRejected: () => {},
    setListening: () => {}, onDecideCall: () => {},
    ...props,
  });
  return null;
}

const render = async (props: Partial<Inputs>) => { await act(async () => { root.render(<Harness {...props} />); }); };
const commit = async (next: TimeRange) => { await act(async () => { adjust!.onCommit(next); await Promise.resolve(); await Promise.resolve(); }); };
const applied = (over: Partial<Inputs> = {}): Partial<Inputs> => ({
  timeline: working, beforeTimeline: before, reviewingEdit: appliedEdit, focusThread: thread, appliedCut: { start: 50, end: 52 }, cutKey: "cut-key", ...over,
});
const editing = (over: Partial<Inputs> = {}): Partial<Inputs> => ({ timeline: captioned, head: "v3", reviewingEdit: captionEdit, focusThread: thread, ...over });

const store = useProjectStore.getState();
const steps = () => useUndoStore.getState().steps;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  adjust = undefined;
  transcripts = [transcript];
  useUndoStore.setState({ steps: [], error: undefined, notice: undefined });
  vi.spyOn(player, "pause").mockImplementation(() => {});
  vi.spyOn(player, "play").mockImplementation(() => Promise.resolve() as never);
  vi.spyOn(player, "seek").mockImplementation(() => {});
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState({ current: store.current, adjustCut: store.adjustCut, adjustEdit: store.adjustEdit, reviseStagedCut: store.reviseStagedCut });
  vi.restoreAllMocks();
});

describe("Undo after an edge drag", () => {
  const project = { changes: [], tasks: [{ id: "earlier", state: "running", context: {} } as Task] };
  const revert = vi.fn(async (_version: string) => {});
  const undo = () => undoLast("prj_test", project, revert);

  beforeEach(() => {
    revert.mockClear();
    vi.spyOn(api, "cancelTask").mockResolvedValue({ task: { id: "earlier", state: "cancelled" } as Task });
    recordUndo({ kind: "revision", projectId: "prj_test", taskId: "earlier" });
  });

  it("dismisses a failed one-frame drag without stopping the earlier revision", async () => {
    useProjectStore.setState({ adjustEdit: vi.fn(async () => { throw new Error("The video changed. Try again."); }) });
    await render(editing());
    await commit({ start: 10 + PAD, end: 14 });
    expect(useUndoStore.getState().error?.text).toBe("The video changed. Try again.");
    expect(await undo()).toBeUndefined();
    expect(useUndoStore.getState().error).toBeUndefined();
    expect(api.cancelTask).not.toHaveBeenCalled();
    expect(revert).not.toHaveBeenCalled();
    expect(steps()).toMatchObject([{ taskId: "earlier" }]);
    expect(await undo()).toMatchObject({ taskId: "earlier" });
  });

  it.each([false, true])("waits for a cut drag to save and takes back only its version (removed %s)", async rejected => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    useProjectStore.setState({ adjustCut: vi.fn(() => answer.promise) });
    await render(applied());
    await commit({ start: rejected ? 52 : 50.5, end: 52 });
    expect(hasPendingUndo("prj_test")).toBe(true);
    const running = undo();
    expect(api.cancelTask).not.toHaveBeenCalled();
    await act(async () => answer.resolve({ version: "drag", rejected }));
    expect(await running).toMatchObject({ version: "drag", word: rejected ? "Reject" : "Adjust" });
    expect(revert).toHaveBeenCalledExactlyOnceWith("drag");
    expect(steps()).toMatchObject([{ taskId: "earlier" }]);
    expect(hasPendingUndo("prj_test")).toBe(false);
  });

  it("holds the edges while ⌘Z waits for a Reject on its way, and takes back the Reject", async () => {
    const adjustCut = vi.fn(async () => ({ version: "drag", rejected: false }));
    useProjectStore.setState({ adjustCut });
    await render(applied());
    const settled = beginPendingUndo("prj_test", { word: "Reject" });
    const running = undo();
    // Neither a drag nor a nudge starts until ⌘Z has taken its step back.
    expect(adjust!.busy?.()).toBe(true);
    await commit({ start: 50.5, end: 52 });
    expect(adjustCut).not.toHaveBeenCalled();
    settled.recording(() => recordUndo({ kind: "revision", word: "Reject", projectId: "prj_test", version: "rejected" }));
    settled();
    expect(await running).toMatchObject({ word: "Reject", version: "rejected" });
    expect(revert).toHaveBeenCalledExactlyOnceWith("rejected");
    expect(adjust!.busy?.()).toBe(false);
    await commit({ start: 50.5, end: 52 });
    expect(adjustCut).toHaveBeenCalledOnce();
  });

  it("consumes just one Undo when the drag fails while Undo is waiting", async () => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    useProjectStore.setState({ adjustEdit: vi.fn(() => answer.promise) });
    await render(editing());
    await commit({ start: 9, end: 14 });
    const running = undo();
    await act(async () => answer.resolve(Promise.reject(new Error("The video changed.")) as never));
    expect(await running).toBeUndefined();
    expect(api.cancelTask).not.toHaveBeenCalled();
    expect(useUndoStore.getState().notice).toBeUndefined();
    expect(useUndoStore.getState().error).toBeUndefined();
    expect(await undo()).toMatchObject({ taskId: "earlier" });
  });

  const stale = new ScarletApiError(409, "cut_changed", "The video changed. Try again.");
  function staleDrag(edit: ThreadEdit) {
    const adjustEdit = vi.fn<typeof store.adjustEdit>().mockRejectedValueOnce(stale).mockResolvedValue({ version: "drag", rejected: false });
    useProjectStore.setState({ adjustEdit, current: { id: "prj_test", project: { branch: "main", head: "latest" } } as ProjectData });
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: "latest", edits: [edit] });
    return adjustEdit;
  }

  it("retries the same edge once when another edit landed beside it, then undoes just the drag", async () => {
    // Re-projecting an unchanged edit can recover fractions of a microsecond lost to rounding.
    const range = { start: 10.0000002, end: 13.9999993 };
    const adjustEdit = staleDrag({ ...captionEdit, range });
    await render(editing());
    const next = { start: 10 + PAD, end: 14 };
    await commit(next);
    expect(adjustEdit).toHaveBeenCalledTimes(2);
    expect(adjustEdit).toHaveBeenLastCalledWith(thread.id, "latest", expect.objectContaining({ range }), next);
    expect(useUndoStore.getState().error).toBeUndefined();
    await undo();
    expect(revert).toHaveBeenCalledExactlyOnceWith("drag");
    expect(api.cancelTask).not.toHaveBeenCalled();
  });

  it.each([{ range: { start: 10 + PAD, end: 14 } }, { rejected: true as const }, { changeId: "replacement" }])(
    "doesn't retry a drag on a changed target %j", async change => {
      const adjustEdit = staleDrag({ ...captionEdit, ...change });
      await render(editing());
      await commit({ start: 9, end: 14 });
      expect(adjustEdit).toHaveBeenCalledTimes(1);
      expect(useUndoStore.getState().error?.text).toBe(stale.message);
      await undo();
      expect(api.cancelTask).not.toHaveBeenCalled();
    },
  );

  it.each(["undo", "switch edits"] as const)("skips a retry if the editor chooses to %s while checking the target", async action => {
    const adjustEdit = staleDrag(captionEdit);
    const fresh = deferred<{ version: string; edits: ThreadEdit[] }>();
    vi.mocked(api.threadEdits).mockReturnValueOnce(fresh.promise);
    await render(editing());
    await commit({ start: 9, end: 14 });
    expect(api.threadEdits).toHaveBeenCalledOnce();
    const waiting = action === "undo" ? undo() : undefined;
    if (action === "switch edits") await render(applied());
    await act(async () => fresh.resolve({ version: "latest", edits: [captionEdit] }));
    await waiting;
    expect(adjustEdit).toHaveBeenCalledTimes(1);
    expect(api.cancelTask).not.toHaveBeenCalled();
    expect(useUndoStore.getState().error).toBeUndefined();
    expect(steps()).toMatchObject([{ taskId: "earlier" }]);
  });

  function staleCutDrag(edit: ThreadEdit, error: Error = stale) {
    const adjustCut = vi.fn<typeof store.adjustCut>().mockRejectedValueOnce(error).mockResolvedValue({ version: "drag", rejected: false });
    useProjectStore.setState({ adjustCut, current: { id: "prj_test", project: { branch: "main", head: "latest" } } as ProjectData });
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: "latest", edits: [edit] });
    return adjustCut;
  }

  it.each<[string, Partial<ThreadEdit>]>([
    ["the saved cut", { comparisonPending: true }],
    ["the saved cut and a copy for its Before, as an older engine does", { beforeCut: { version: "copy", removed: { start: 48, end: 50 } }, savedCut: appliedEdit.beforeCut }],
  ])("retries a cut's edge once where another edit moved the cut, then undoes just the drag, when the engine lists %s", async (_listed, change) => {
    // Two seconds went before it, so it sits earlier. It is still moved from the footage it took out.
    const adjustCut = staleCutDrag({ ...appliedEdit, range: { start: 48, end: 48 }, at: 48, ...change });
    await render(applied());
    await commit({ start: 50.5, end: 53 });
    expect(adjustCut).toHaveBeenCalledTimes(2);
    expect(adjustCut).toHaveBeenLastCalledWith(thread.id, "latest",
      { changeId: "chg_cut", spot: 0, label: "Trimmed the pause", range: { start: 48, end: 48 }, at: 48, before: appliedEdit.beforeCut },
      { start: 50.5, end: 53 });
    expect(useUndoStore.getState().error).toBeUndefined();
    await undo();
    expect(revert).toHaveBeenCalledExactlyOnceWith("drag");
    expect(api.cancelTask).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<ThreadEdit>]>([
    ["put back in part", { beforeCut: { version: "v1", removed: { start: 50, end: 51.5 } } }],
    ["rejected", { rejected: true }],
    ["replaced", { changeId: "replacement" }],
    ["no longer placed on the video", { at: undefined }],
  ])("doesn't retry a drag on a cut that is by then %s", async (_now, change) => {
    const adjustCut = staleCutDrag({ ...appliedEdit, ...change });
    await render(applied());
    await commit({ start: 50.5, end: 52 });
    expect(api.threadEdits).toHaveBeenCalledOnce();
    expect(adjustCut).toHaveBeenCalledTimes(1);
    expect(useUndoStore.getState().error?.text).toBe(stale.message);
    await undo();
    expect(api.cancelTask).not.toHaveBeenCalled();
  });

  it("doesn't retry a cut's edge the engine won't move", async () => {
    const adjustCut = staleCutDrag(appliedEdit, new ScarletApiError(409, "needs_scarlet", "This cut can’t be adjusted directly. Use Revise instead."));
    await render(applied());
    await commit({ start: 50.5, end: 52 });
    expect(api.threadEdits).not.toHaveBeenCalled();
    expect(adjustCut).toHaveBeenCalledTimes(1);
    expect(useUndoStore.getState().error?.text).toBe("This cut can’t be adjusted directly. Use Revise instead.");
  });

  it.each(["a cut's edge", "a caption's edge"])("says the video changed, not to use Revise, when the newer video has no room to move %s that far", async edge => {
    const [adjusts, opened, next] = edge === "a cut's edge"
      ? [staleCutDrag(appliedEdit), applied(), { start: 50, end: 55 }] : [staleDrag(captionEdit), editing(), { start: 10, end: 18 }];
    adjusts.mockRejectedValueOnce(new ScarletApiError(409, "needs_scarlet", "This edit can’t be adjusted directly. Use Revise instead."));
    await render(opened);
    await commit(next);
    expect(adjusts).toHaveBeenCalledTimes(2);
    expect(useUndoStore.getState().error?.text).toBe(stale.message);
    // Any other failure says its own reason.
    adjusts.mockRejectedValueOnce(stale).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await commit(next);
    expect(adjusts).toHaveBeenCalledTimes(4);
    expect(useUndoStore.getState().error?.text).toBe(ENGINE_UNREACHABLE);
  });

  it.each(["undo", "switch edits"] as const)("skips a cut's retry if the editor chooses to %s while checking it", async action => {
    const adjustCut = staleCutDrag(appliedEdit);
    const fresh = deferred<{ version: string; edits: ThreadEdit[] }>();
    vi.mocked(api.threadEdits).mockReturnValueOnce(fresh.promise);
    await render(applied());
    await commit({ start: 50.5, end: 52 });
    expect(api.threadEdits).toHaveBeenCalledOnce();
    const waiting = action === "undo" ? undo() : undefined;
    if (action === "switch edits") await render(editing());
    await act(async () => fresh.resolve({ version: "latest", edits: [appliedEdit] }));
    await waiting;
    expect(adjustCut).toHaveBeenCalledTimes(1);
    expect(api.cancelTask).not.toHaveBeenCalled();
    expect(useUndoStore.getState().error).toBeUndefined();
    expect(steps()).toMatchObject([{ taskId: "earlier" }]);
  });

  it("lets a newly saved step take priority over a failed drag", async () => {
    useProjectStore.setState({ adjustEdit: vi.fn(async () => { throw new Error("The video changed."); }) });
    await render(editing());
    await commit({ start: 9, end: 14 });
    recordUndo({ kind: "revision", projectId: "prj_test", word: "Adjust", version: "newer" });
    expect(await undo()).toMatchObject({ version: "newer" });
    expect(revert).toHaveBeenCalledExactlyOnceWith("newer");
    expect(api.cancelTask).not.toHaveBeenCalled();
  });
});

describe("an applied cut's edges", () => {
  it("move between the cuts either side of it, a frame short of each", async () => {
    await render(applied({ otherCuts: [{ start: 10, end: 20 }, { start: 40, end: 45 }, { start: 49, end: 53 }], stagedAround: [{ removed: { start: 60, end: 61 } }, { removed: { start: 90, end: 95 } }] }));
    expect(adjust).toMatchObject({ tone: "cut", bandPrefix: "Cut", removeLabel: "Put back" });
    expect(adjust!.bounds.minStart).toBeCloseTo(45 + PAD, 6);
    expect(adjust!.bounds.maxStart).toBe(52);
    expect(adjust!.bounds.minEnd).toBe(50);
    expect(adjust!.bounds.maxEnd).toBeCloseTo(60 - PAD, 6);
  });

  it("move as far as the footage either side allows when no other cut is near", async () => {
    await render(applied());
    expect(adjust!.bounds.minStart).toBeCloseTo(PAD, 6);
    expect(adjust!.bounds.maxEnd).toBeCloseTo(200 - PAD, 6);
  });

  it("never pull an edge backward when a neighboring cut sits right up against it", async () => {
    await render(applied({ otherCuts: [{ start: 48, end: 50 }, { start: 52, end: 52.2 }] }));
    expect(adjust!.bounds.minStart).toBe(50);
    expect(adjust!.bounds.maxEnd).toBe(52);
  });

  it("don't move for a cut too short to hold, an interior cut mapped onto 0:00, or a join the working cut doesn't have, and say why", async () => {
    // Held where they are, with the reason on the dimmed handles instead of a move.
    const held = (why: string) => {
      expect(adjust?.locked).toBe(`Can’t drag this cut: ${why}. Revise (R) to change it.`);
      expect(adjust?.describeEdge).toBeUndefined();
      expect(adjust?.bounds.minStart).toBe(adjust?.bounds.maxStart);
      expect(adjust?.bounds.minEnd).toBe(adjust?.bounds.maxEnd);
    };
    await render(applied({ reviewingEdit: { ...appliedEdit, beforeCut: { version: "v1", removed: { start: 50, end: 50.01 } } } }));
    held("a later edit changed the footage around it");
    await render(applied({ reviewingEdit: { ...appliedEdit, at: 0 } }));
    held("a later edit changed the footage around it");
    await render(applied({ reviewingEdit: { ...appliedEdit, at: 120 } }));
    held("a later edit changed the footage around it");
    // Hemmed in a frame from the cuts either side, neither edge has anywhere to go.
    await render(applied({ appliedCut: { start: 50, end: 50 }, otherCuts: [{ start: 49, end: 50 - PAD }], stagedAround: [{ removed: { start: 50 + PAD, end: 51 } }] }));
    held("neither edge has anywhere to go");
  });

  it("don't move for a rejected cut, a marker, one on its way out, or with nothing open", async () => {
    for (const over of [{ reviewingEdit: { ...appliedEdit, rejected: true } }, { reviewingEdit: { ...appliedEdit, marker: true } }, { leaving: true }, { focusThread: undefined }] as Partial<Inputs>[]) {
      await render(applied(over));
      expect(adjust).toBeUndefined();
    }
    await render({});
    expect(adjust).toBeUndefined();
  });

  it("say what a drag puts back or takes out, by the words it crosses", async () => {
    await render(applied());
    const say = adjust!.describeEdge!;
    expect(say("end", 52, 50, { start: 50, end: 50 })).toEqual({ text: "Put back whole cut", tone: "put-back" });
    expect(say("start", 50, 50.01, { start: 50.01, end: 52 })).toEqual({ text: "Cut start", tone: "neutral" });
    expect(say("end", 52, 52.01, { start: 50, end: 52.01 })).toEqual({ text: "Cut end", tone: "neutral" });
    expect(say("start", 50, 51, { start: 51, end: 52 })).toEqual({ text: "Put back “um well”", tone: "put-back", delta: "+1.00 s" });
    expect(say("end", 52, 53, { start: 50, end: 53 })).toEqual({ text: "Cut “anyway”", tone: "take-out", delta: "−1.00 s" });
    expect(say("start", 50, 52, { start: 52, end: 53 })).toEqual({ text: "Put back “um well you know …”", tone: "put-back", delta: "+2.00 s" });
    expect(say("start", 50, 49, { start: 49, end: 52 })).toEqual({ text: "Cut", tone: "take-out", delta: "−1.00 s" });
    expect(say("end", 52, 51.98, { start: 50, end: 51.98 })).toEqual({ text: "Put back", tone: "put-back", delta: "+0.02 s" });
  });

  it("say only the plain change while the transcript hasn't loaded", async () => {
    transcripts = [];
    await render(applied());
    expect(adjust!.describeEdge!("start", 50, 51, { start: 51, end: 52 })).toEqual({ text: "Put back", tone: "put-back", delta: "+1.00 s" });
  });

  it("save a drag on the engine, ready to undo, and play the cut from after it", async () => {
    const adjustCut = vi.fn(async () => ({ version: "v4", rejected: false }));
    useProjectStore.setState({ adjustCut });
    const setCutSide = vi.fn();
    await render(applied({ setCutSide, singleEdit: true, cutName: "Cut 0:50" }));
    await commit({ start: 50.5, end: 52 });
    expect(adjustCut).toHaveBeenCalledWith("thr_1", "v2",
      { changeId: "chg_cut", spot: 0, label: "Trimmed the pause", range: { start: 50, end: 50 }, at: 50, before: appliedEdit.beforeCut },
      { start: 50.5, end: 52 });
    expect(steps()).toEqual([expect.objectContaining({ kind: "revision", word: "Adjust", projectId: "prj_test", version: "v4", threadId: "thr_1", edit: { changeId: "chg_cut", spot: 0, single: true }, name: "Cut 0:50" })]);
    expect(player.pause).toHaveBeenCalled();
    const next = setCutSide.mock.calls[0]![0] as (prev: AppliedCutSide | undefined) => AppliedCutSide;
    expect(next(undefined)).toEqual({ key: "cut-key", side: "after", take: 1 });
    expect(next({ key: "cut-key", side: "after", take: 2 } as AppliedCutSide)).toMatchObject({ side: "after", take: 3 });
    expect(next({ key: "cut-key", side: "before", take: 2 } as AppliedCutSide)).toMatchObject({ side: "before", take: 3 });
    expect(next({ key: "other", side: "before", take: 5 } as AppliedCutSide)).toMatchObject({ side: "after", take: 1 });
  });

  it("puts the whole cut back when pulled to nothing, and hands over to the version the engine made when it rejects the cut", async () => {
    const adjustCut = vi.fn(async (..._args: unknown[]) => ({ version: "v5", rejected: true }));
    useProjectStore.setState({ adjustCut });
    const onEngineLeave = vi.fn(), onAppliedRejected = vi.fn();
    await render(applied({ onEngineLeave, onAppliedRejected }));
    await commit({ start: 51, end: 51 });
    expect(adjustCut.mock.calls[0]![3]).toEqual({ start: 51, end: 51 });
    expect(onEngineLeave.mock.calls).toEqual([[true]]);
    expect(onAppliedRejected).toHaveBeenCalledWith("v5");
    expect(steps()).toEqual([expect.objectContaining({ word: "Reject", version: "v5", edit: { changeId: "chg_cut", spot: 0 } })]);
    expect(steps()[0]).not.toHaveProperty("name");
    expect(player.pause).not.toHaveBeenCalled();
  });

  it("says why a drag couldn't be saved and stays on the cut", async () => {
    useProjectStore.setState({ adjustCut: vi.fn(async () => { throw new Error("The project moved on."); }) });
    const onEngineLeave = vi.fn();
    await render(applied({ onEngineLeave }));
    await commit({ start: 51, end: 51 });
    expect(onEngineLeave.mock.calls).toEqual([[true], [false]]);
    expect(useUndoStore.getState().error).toEqual({ projectId: "prj_test", failedDrag: true, text: "The project moved on.", at: expect.any(Number) });
    await commit({ start: 50.5, end: 52 });
    expect(onEngineLeave).toHaveBeenCalledTimes(2);
  });

  it("saves one drag at a time, and none without a head or a cut key", async () => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    const adjustCut = vi.fn(() => answer.promise);
    useProjectStore.setState({ adjustCut });
    await render(applied());
    await commit({ start: 50.5, end: 52 });
    await commit({ start: 50.6, end: 52 });
    expect(adjustCut).toHaveBeenCalledTimes(1);
    await act(async () => { answer.resolve({ version: "v4", rejected: false }); });
    await commit({ start: 50.6, end: 52 });
    expect(adjustCut).toHaveBeenCalledTimes(2);

    await render(applied({ head: null }));
    await commit({ start: 50.5, end: 52 });
    await render(applied({ cutKey: undefined }));
    await commit({ start: 50.5, end: 52 });
    expect(adjustCut).toHaveBeenCalledTimes(2);
  });
});

describe("a timed edit's edges", () => {
  it("move a caption, named for its kind, with Remove at nothing", async () => {
    await render(editing());
    expect(adjust).toMatchObject({ tone: "edit", bandPrefix: "Text", removeLabel: "Remove" });
    expect(adjust!.bounds).toMatchObject({ minStart: 0, maxStart: 14, minEnd: 10 });
  });

  it("read the clips the change made or changed, and the whole timeline when it names none", async () => {
    for (const ops of [[{ op: "addClip", trackId: "c1", clip: { id: "cap_1" } }, { op: "updateClip", clipId: "cap_1", patch: {} }], [{ op: "rippleDelete", start: 0, end: 1 }], []]) {
      await render(editing({ shownChange: { id: "chg_cap", ops } as unknown as Change }));
      expect(adjust?.bounds.maxStart).toBe(14);
    }
  });

  describe("of an edit on dialogue", () => {
    const cut = { ...timelineFromKeepRanges("prj_test", "med_a", [{ start: 0, end: 10 }, { start: 12, end: 20 }, { start: 25, end: 50 }], { audioMediaId: "med_mic" }), version: "v1" } as Timeline;
    const range = { start: 10, end: 18 };
    const louder = [{ op: "updateClip" as const, clipId: cut.tracks[1]!.clips[1]!.id, patch: { volume: 1.5 } }];
    const raised = { ...applyOps(cut, louder), version: "v2" };
    const change = (id: string, over: object = {}) => ({ id, fromVersion: "v1", toVersion: "v2", author: { type: "agent", name: "Scarlet" }, timelineEdits: [{ label: "Louder", range }], ...over }) as unknown as Change;
    const edit = (changeId: string, kind = "audio") => ({ ...captionEdit, changeId, spot: 0, range, kind }) as ThreadEdit;

    it("don't show when it only changed the level", async () => {
      await render(editing({ timeline: raised, head: "v2", reviewingEdit: edit("chg_l"), shownChange: change("chg_l", { ops: louder }) }));
      expect(adjust).toBeUndefined();
    });

    it("read the saves before this one, as the engine does", async () => {
      const laid = change("chg_first", { ops: [{ op: "addClip", trackId: cut.tracks[1]!.id, clip: cut.tracks[1]!.clips[1] }] });
      const revised = change("chg_l", { ops: louder, timelineEdits: [{ label: "Louder", range, replaces: { changeId: "chg_first", spot: 0 } }] });
      useProjectStore.setState({ current: { id: "prj_test", changes: [laid, revised] } as unknown as ProjectData });
      await render(editing({ timeline: raised, head: "v2", reviewingEdit: edit("chg_l"), shownChange: laid }));
      expect(adjust?.bounds).toMatchObject({ mode: "overlay" });
    });

    it("compare the versions either side of a save of the whole video", async () => {
      // The same line, in step with the camera, on a track that had nothing there before.
      const lone = { ...cut, version: "v0", tracks: [cut.tracks[0]!, { ...cut.tracks[1]!, clips: [] }] };
      const one = { ...cut, version: "v9", tracks: [cut.tracks[0]!, { ...cut.tracks[1]!, clips: [{ ...cut.tracks[1]!.clips[1]!, mediaId: "med_a" } as Timeline["tracks"][number]["clips"][number]] }] };
      const read = vi.spyOn(api, "timeline").mockImplementation(async (_id, version) => ({ timeline: version === "v0" ? lone : version === "v1" ? cut : raised }) as never);
      await render(editing({ timeline: raised, head: "v2", reviewingEdit: edit("chg_w"), shownChange: change("chg_w") }));
      await act(async () => {});
      expect(read).toHaveBeenCalledWith("prj_test", "v1");
      expect(adjust).toBeUndefined();
      await render(editing({ timeline: one, head: "v9", reviewingEdit: edit("chg_x"), shownChange: change("chg_x", { fromVersion: "v0", toVersion: "v9" }) }));
      await act(async () => {});
      expect(adjust?.bounds).toMatchObject({ mode: "overlay" });
    });
  });

  it("don't move for a moment, a marked range, an edit at a point, or one Scarlet must rethink", async () => {
    for (const over of [{ selectedMoment: true }, { hasReviewRange: true }, { reviewingEdit: { ...captionEdit, range: { start: 10, end: 10 } } },
      { reviewingEdit: { ...captionEdit, at: 10 } }, { reviewingEdit: { ...captionEdit, kind: "cut" } }, { leaving: true }] as Partial<Inputs>[]) {
      await render(editing(over));
      expect(adjust).toBeUndefined();
    }
  });

  it("say where a dragged edge now starts or ends, and the word it lands on", async () => {
    await render(editing());
    const say = adjust!.describeEdge!;
    expect(say("end", 14, 10, { start: 10, end: 10 })).toEqual({ text: "Remove text", tone: "take-out" });
    expect(say("start", 10, 10.01, { start: 10.01, end: 14 })).toEqual({ text: "Starts here", tone: "neutral" });
    expect(say("end", 14, 14.01, { start: 10, end: 14.01 })).toEqual({ text: "Ends here", tone: "neutral" });
    expect(say("start", 10, 9, { start: 9, end: 14 })).toEqual({ text: "Starts earlier", tone: "put-back", delta: "+1.00 s" });
    expect(say("start", 10, 10.1, { start: 10.1, end: 14 })).toEqual({ text: "Starts later · on “hello”", tone: "neutral", delta: "−0.10 s" });
    expect(say("end", 14, 15, { start: 10, end: 15 })).toEqual({ text: "Ends later", tone: "put-back", delta: "+1.00 s" });
    expect(say("end", 14, 13.8, { start: 10, end: 13.8 })).toEqual({ text: "Ends earlier · on “there”", tone: "neutral", delta: "−0.20 s" });
  });

  it("names an edit of no kind plainly when pulled to nothing", async () => {
    await render(editing({ reviewingEdit: { ...captionEdit, kind: undefined } }));
    expect(adjust).toMatchObject({ bandPrefix: "Edit", removeLabel: "Remove" });
    expect(adjust!.describeEdge!("start", 10, 14, { start: 14, end: 14 })?.text).toBe("Remove edit");
  });

  it("call a split edit pulled to nothing a straight cut", async () => {
    const media = [{ id: "m_main", kind: "video", name: "main.mp4", path: "main.mp4", duration: 20, fps: 30, hasAudio: true }] as MediaAsset[];
    const raw = { ...emptyTimeline("prj_test"), version: "v6", tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("m_main", 0, 5, 0, { id: "shot1" }), makeMediaClip("m_main", 8, 16, 5, { id: "shot2" })] }] } as Timeline;
    const split = applyOps(raw, splitJoinOps(raw, media, FPS, [{ at: 5, shift: -0.5 }]).ops);
    await render(editing({ timeline: split, media, reviewingEdit: { ...captionEdit, kind: "split", range: { start: 4.5, end: 5 } } }));
    expect(adjust).toMatchObject({ bandPrefix: "Split edit", removeLabel: "Straight cut" });
    expect(adjust!.describeEdge!("start", 4.5, 5, { start: 5, end: 5 })).toEqual({ text: "Straight cut", tone: "take-out" });
  });

  it("save a drag on the engine, frame a second before the edge that moved, and only resume playing if it was playing", async () => {
    const adjustEdit = vi.fn(async () => ({ version: "v7", rejected: false }));
    useProjectStore.setState({ adjustEdit });
    vi.spyOn(player, "isPlaying").mockReturnValue(false);
    await render(editing({ cutName: "Edit 0:10" }));
    await commit({ start: 9, end: 14 });
    expect(adjustEdit).toHaveBeenCalledWith("thr_1", "v3", { changeId: "chg_cap", spot: 1, label: "Opening caption", range: { start: 10, end: 14 }, kind: "text" }, { start: 9, end: 14 });
    expect(player.seek).toHaveBeenLastCalledWith(8, true);
    expect(player.play).not.toHaveBeenCalled();
    expect(steps()).toEqual([expect.objectContaining({ kind: "revision", word: "Adjust", version: "v7", edit: { changeId: "chg_cap", spot: 1 }, name: "Edit 0:10" })]);

    vi.spyOn(player, "isPlaying").mockReturnValue(true);
    await commit({ start: 10, end: 15 });
    expect(player.seek).toHaveBeenLastCalledWith(14, true);
    expect(player.play).toHaveBeenCalledTimes(1);
    await commit({ start: 0.5, end: 14 });
    expect(player.seek).toHaveBeenLastCalledWith(0, true);
  });

  it("leaves out an edit's kind when it has none, and hands over when the engine rejects a removal", async () => {
    const adjustEdit = vi.fn(async (..._args: unknown[]) => ({ version: "v8", rejected: true }));
    useProjectStore.setState({ adjustEdit });
    const onEngineLeave = vi.fn(), onAppliedRejected = vi.fn();
    await render(editing({ reviewingEdit: { ...captionEdit, kind: undefined }, onEngineLeave, onAppliedRejected, singleEdit: true }));
    await commit({ start: 12, end: 12 });
    expect(adjustEdit.mock.calls[0]![2]).toEqual({ changeId: "chg_cap", spot: 1, label: "Opening caption", range: { start: 10, end: 14 } });
    expect(onEngineLeave.mock.calls).toEqual([[true]]);
    expect(onAppliedRejected).toHaveBeenCalledWith("v8");
    expect(steps()).toEqual([expect.objectContaining({ word: "Reject", edit: { changeId: "chg_cap", spot: 1, single: true } })]);
    expect(player.seek).not.toHaveBeenCalled();
  });

  it("says why a drag couldn't be saved, and saves one at a time", async () => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    const adjustEdit = vi.fn(() => answer.promise);
    useProjectStore.setState({ adjustEdit });
    const onEngineLeave = vi.fn();
    await render(editing({ onEngineLeave }));
    await commit({ start: 12, end: 12 });
    await commit({ start: 9, end: 14 });
    expect(adjustEdit).toHaveBeenCalledTimes(1);
    await act(async () => { answer.resolve(Promise.reject(new Error("No such clip.")) as never); });
    expect(onEngineLeave.mock.calls).toEqual([[true], [false]]);
    expect(useUndoStore.getState().error).toEqual({ projectId: "prj_test", failedDrag: true, text: "No such clip.", at: expect.any(Number) });

    adjustEdit.mockClear();
    await render(editing({ head: null }));
    await commit({ start: 9, end: 14 });
    expect(adjustEdit).not.toHaveBeenCalled();
  });
});

describe("a waiting call's edges", () => {
  const heard = { start: 105, end: 107 };
  const openCall = { index: 1, start: 105, end: 107, verdict: "ask", reason: "A retake.", summary: "Second take" } as Call;
  const listening: Listening = { changeId: "chg_pass", index: 1, cut: heard, side: "after", take: 0, key: "chg_pass/1" };
  const callView = { timeline: before, cut: heard, duration: 200, toWorking: { toMedia: (t: number) => t + 10 }, shown: [{ removed: { start: 103, end: 104 } }, { removed: { start: 108, end: 109 } }] };
  const calling = (over: Partial<Inputs> = {}): Partial<Inputs> => ({
    timeline: null, pass: { id: "chg_pass", fromVersion: "v0" } as Change, openCall, listening, heard, callTimeline: before,
    passRemovals: [{ start: 100, end: 102 }, heard, { start: 110, end: 112 }], ...over,
  });

  it("stop short of the pass's own cuts and the cuts already shown either side", async () => {
    await render(calling());
    expect(adjust).toMatchObject({ tone: "call", bandPrefix: "Cut", removeLabel: "Put back" });
    expect(adjust!.bounds.minStart).toBeCloseTo(102 + PAD, 6);
    expect(adjust!.bounds.maxEnd).toBeCloseTo(110 - PAD, 6);
    // Those cuts draw nothing while the call is open: the edge says what stopped it, at the place it stopped.
    expect(adjust!.stops).toEqual({ start: { at: adjust!.bounds.minStart, why: "Up to the cut before" }, end: { at: adjust!.bounds.maxEnd, why: "Up to the cut after" } });
    await render(calling({ callView }));
    expect(adjust!.bounds).toEqual({ minStart: expect.closeTo(104 + PAD, 6), maxStart: 107, minEnd: 105, maxEnd: expect.closeTo(108 - PAD, 6) });
    expect(adjust!.stops?.start?.why).toBe("Up to the cut before");
  });

  it("move freely past a cut that overlaps the call, and stay put when the nearest cut before it isn't placed", async () => {
    await render(calling({ passRemovals: [{ start: 104, end: 106 }, heard] }));
    expect(adjust!.bounds).toEqual({ minStart: 0, maxStart: 107, minEnd: 105, maxEnd: 200 });
    await render(calling({ passRemovals: [undefined, heard] }));
    expect(adjust).toBeUndefined();
    await render(calling({ openCall: { ...openCall, index: 2 }, passRemovals: [undefined, { start: 100, end: 102 }, heard] }));
    expect(adjust!.bounds.minStart).toBeCloseTo(102 + PAD, 6);
  });

  it("don't move while the call is in conflict, sent back, being decided, or not listened to", async () => {
    for (const over of [{ conflict: true }, { openCallBack: true }, { deciding: true }, { listening: undefined }] as Partial<Inputs>[]) {
      await render(calling(over));
      expect(adjust).toBeUndefined();
    }
  });

  it("revise the staged cut where it sits on the working cut, ready to undo, and listen to it again from after", async () => {
    const reviseStagedCut = vi.fn(async () => ({ change: { id: "chg_rev" } as Change, index: 4 }));
    useProjectStore.setState({ reviseStagedCut });
    const setListening = vi.fn();
    await render(calling({ callView, setListening, cutName: "Cut 1:45" }));
    await commit({ start: 104.5, end: 107 });
    expect(reviseStagedCut).toHaveBeenCalledWith("chg_pass", 1, { start: 114.5, end: 117, version: "v1", reason: "A retake.", summary: "Second take" });
    expect(steps()).toEqual([expect.objectContaining({ kind: "callAdjust", word: "Adjust", projectId: "prj_test", changeId: "chg_rev", replacedId: "chg_pass", index: 4, name: "Cut 1:45" })]);
    expect(player.pause).toHaveBeenCalled();
    const next = setListening.mock.calls[0]![0] as (prev: Listening | undefined) => Listening;
    expect(next(undefined)).toEqual({ changeId: "chg_rev", index: 4, cut: { start: 114.5, end: 117 }, side: "after", take: 1, key: "chg_rev/4" });
    expect(next({ ...listening, side: "before", take: 2 })).toMatchObject({ side: "before", take: 3 });
    expect(next({ ...listening, take: 2 }).take).toBe(3);
  });

  it("sends the drag as it is without a view to map it, and leaves out a summary the call doesn't have", async () => {
    const reviseStagedCut = vi.fn(async () => ({ change: { id: "chg_rev" } as Change, index: 1 }));
    useProjectStore.setState({ reviseStagedCut });
    await render(calling({ openCall: { ...openCall, summary: undefined } }));
    await commit({ start: 104, end: 107.5 });
    expect(reviseStagedCut).toHaveBeenCalledWith("chg_pass", 1, { start: 104, end: 107.5, version: "v1", reason: "A retake." });
    expect(steps()[0]).not.toHaveProperty("name");
  });

  it("records a delayed trim without reopening its closed call or pausing playback", async () => {
    const answer = deferred<{ change: Change; index: number }>();
    const setListening = vi.fn();
    useProjectStore.setState({ reviseStagedCut: vi.fn(() => answer.promise) });
    await render(calling({ setListening }));
    await commit({ start: 104, end: 107 });
    await render({ setListening });
    await act(async () => answer.resolve({ change: { id: "revised" } as Change, index: 1 }));
    expect(steps()[0]).toMatchObject({ kind: "callAdjust", changeId: "revised" });
    expect(setListening).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
  });

  it("says why a revision couldn't be saved, and saves one at a time", async () => {
    const answer = deferred<{ change: Change; index: number }>();
    const reviseStagedCut = vi.fn(() => answer.promise);
    useProjectStore.setState({ reviseStagedCut });
    await render(calling());
    await commit({ start: 104, end: 107 });
    await commit({ start: 104.5, end: 107 });
    expect(reviseStagedCut).toHaveBeenCalledTimes(1);
    await act(async () => { answer.resolve(Promise.reject(new Error("The pass was applied.")) as never); });
    expect(useUndoStore.getState().error).toEqual({ projectId: "prj_test", failedDrag: true, text: "The pass was applied.", at: expect.any(Number) });
    expect(steps()).toEqual([]);
  });

  it("says nothing of a failed revision once the editor has moved on to something else", async () => {
    const answer = deferred<{ change: Change; index: number }>();
    useProjectStore.setState({ reviseStagedCut: vi.fn(() => answer.promise) });
    await render(calling());
    await commit({ start: 104, end: 107 });
    await render({});
    await act(async () => { answer.resolve(Promise.reject(new Error("The pass was applied.")) as never); });
    expect(useUndoStore.getState().error).toBeUndefined();
  });
});

describe("an edge moved again before the last move is on the band", () => {
  /** The caption once its move has landed: the engine saved it as a new change on a new working cut, and the edit is read again there. */
  const landed = (range: TimeRange, version: string): Partial<Inputs> => {
    const timeline = withClips(version, [{ ...makeTrack("caption", "Captions", "c1"), clips: [{ id: "cap_1", kind: "caption", timelineIn: range.start, timelineOut: range.end, text: "Hello there", enabled: true }] } as Timeline["tracks"][number]]);
    return editing({ timeline, head: version, reviewingEdit: { ...captionEdit, changeId: `chg_${version}`, spot: 0, range, previous: [{ changeId: "chg_cap", spot: 1 }] } as unknown as ThreadEdit });
  };

  it("waits while a move is being saved, and after it until the edit is read again where it landed", async () => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    useProjectStore.setState({ adjustEdit: vi.fn(() => answer.promise) });
    await render(editing());
    expect(adjust!.busy!()).toBe(false);
    await commit({ start: 9, end: 14 });
    expect(adjust!.busy!()).toBe(true);
    // Saved. The band still shows the caption where it was, until the new working cut's edits are read.
    await act(async () => { answer.resolve({ version: "v7", rejected: false }); });
    expect(adjust!.busy!()).toBe(true);
    await render(editing({ head: "v7" }));
    expect(adjust!.busy!()).toBe(true);
    await render(landed({ start: 9, end: 14 }, "v7"));
    expect(adjust!.busy!()).toBe(false);
  });

  it("moves again at once after a save that failed, and after the edit was closed", async () => {
    useProjectStore.setState({ adjustEdit: vi.fn(async () => { throw new Error("The video changed. Try again."); }) });
    await render(editing());
    await commit({ start: 9, end: 14 });
    expect(adjust!.busy!()).toBe(false);

    // Closed before its edits were read again, and opened: nothing holds its edges for good.
    useProjectStore.setState({ adjustEdit: vi.fn(async () => ({ version: "v7", rejected: false })) });
    await commit({ start: 9, end: 14 });
    expect(adjust!.busy!()).toBe(true);
    await render({});
    await render(editing());
    expect(adjust!.busy!()).toBe(false);
  });

  it("lets go of an edge by itself when its saved move never shows as a new edit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      useProjectStore.setState({ adjustEdit: vi.fn(async () => ({ version: "v6", rejected: false })) });
      await render(editing());
      await commit({ start: 9, end: 14 });
      // Saved, and the edit reads as the same one: nothing would ever tell the edge its move had landed.
      expect(adjust!.busy!()).toBe(true);
      vi.advanceTimersByTime(3100);
      expect(adjust!.busy!()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still waits for the move when another edit that landed first has the edit read again while the move is saved", async () => {
    const answer = deferred<{ version: string; rejected: boolean }>();
    useProjectStore.setState({ adjustEdit: vi.fn(() => answer.promise) });
    await render(editing());
    await commit({ start: 9, end: 14 });
    // The same caption, where it was, on the working cut the other edit made.
    await render(editing({ head: "v6", reviewingEdit: { ...captionEdit } }));
    await act(async () => { answer.resolve({ version: "v7", rejected: false }); });
    expect(adjust!.busy!()).toBe(true);
    await render(landed({ start: 9, end: 14 }, "v7"));
    expect(adjust!.busy!()).toBe(false);
  });

  it("waits on an applied cut and on a call as on a timed edit", async () => {
    useProjectStore.setState({ adjustCut: vi.fn(async () => ({ version: "v4", rejected: false })) });
    await render(applied());
    await commit({ start: 50.5, end: 52 });
    expect(adjust!.busy!()).toBe(true);
    // The cut read again on the working cut the move made: half a second of its footage is back.
    const trimmed: Timeline = { ...applyOps(before, [{ op: "rippleDelete", start: 50.5, end: 52 }]), version: "v4" };
    await render(applied({ head: "v4", timeline: trimmed, appliedCut: { start: 50.5, end: 52 },
      reviewingEdit: { ...appliedEdit, changeId: "chg_v4", range: { start: 50.5, end: 50.5 }, at: 50.5, beforeCut: { version: "v1", removed: { start: 50.5, end: 52 } } } }));
    expect(adjust!.busy!()).toBe(false);

    const heard = { start: 105, end: 107 };
    const calling = (pass: Change, cut: TimeRange): Partial<Inputs> => ({
      timeline: null, pass, openCall: { index: 0, start: cut.start, end: cut.end, verdict: "ask", reason: "A retake." } as Call,
      listening: { changeId: pass.id, index: 0, cut, side: "after", take: 0, key: `${pass.id}/0` }, heard: cut, callTimeline: before, passRemovals: [cut],
    });
    const revised = { id: "chg_rev", fromVersion: "v0" } as Change;
    useProjectStore.setState({ reviseStagedCut: vi.fn(async () => ({ change: revised, index: 0 })) });
    await render(calling({ id: "chg_pass", fromVersion: "v0" } as Change, heard));
    await commit({ start: 104.5, end: 107 });
    expect(adjust!.busy!()).toBe(true);
    await render(calling(revised, { start: 104.5, end: 107 }));
    expect(adjust!.busy!()).toBe(false);
  });

  it("doesn't start a second drag from where the band was before the first one landed", async () => {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40, x: 0, y: 0, toJSON() {} });
    const answer = deferred<{ version: string; rejected: boolean }>();
    const adjustEdit = vi.fn<(...args: unknown[]) => Promise<{ version: string; rejected: boolean }>>(() => answer.promise);
    useProjectStore.setState({ adjustEdit });
    /** The caption's band on the timeline, 20 s across 1000 px, with the handles the hook gives it. */
    function OnTimeline(props: Partial<Inputs>) {
      const cutAdjust = useCutAdjust({
        projectId: "prj_test", head: "v2", timeline: working, media: [], fps: FPS,
        otherCuts: [], stagedAround: [], setCutSide: () => {}, onAppliedRejected: () => {}, setListening: () => {}, onDecideCall: () => {},
        ...props,
      });
      return <TimelineScrubber start={0} duration={20} playhead={0} fps={FPS} frameAt={() => undefined} onSeek={() => {}}
        highlight={{ key: "caption", view: { start: 0, end: 20 }, band: props.reviewingEdit!.range }} cutAdjust={cutAdjust} />;
    }
    const show = (props: Partial<Inputs>) => act(async () => { root.render(<OnTimeline {...props} />); });
    const handle = (which: "start" | "end") => container.querySelector<HTMLButtonElement>(`[data-cut-handle="${which}"]`)!;
    const down = (which: "start" | "end", x: number) => act(async () => {
      handle(which).dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, isPrimary: true, clientX: x, bubbles: true }));
    });
    const move = (x: number) => act(async () => {
      document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: x, bubbles: true }));
      await new Promise(requestAnimationFrame);
    });
    const up = (x: number) => act(async () => {
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: x, bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    try {
      await show(editing());
      // The caption runs 10–14 s. Its start is dragged back a second, to 9 s.
      await down("start", 500);
      await move(450);
      await up(450);
      expect(adjustEdit).toHaveBeenCalledTimes(1);
      expect(adjustEdit.mock.calls[0]![3]).toEqual({ start: 9, end: 14 });
      await act(async () => { answer.resolve({ version: "v7", rejected: false }); });

      // The move is saved, and the band is still where it was. The end is grabbed at once and pulled a second later;
      // the edit read on the new working cut comes in under the pointer.
      await down("end", 700);
      await move(750);
      await show(landed({ start: 9, end: 14 }, "v7"));
      await up(750);
      // Begun on the band as it was, that drag asked for 10–15 s: the start went back to where the first drag took it from.
      expect(adjustEdit).toHaveBeenCalledTimes(1);

      // With the first move on the band, the end moves from there.
      await down("end", 700);
      await move(750);
      await up(750);
      expect(adjustEdit).toHaveBeenCalledTimes(2);
      expect(adjustEdit.mock.calls[1]![1]).toBe("v7");
      expect(adjustEdit.mock.calls[1]![3]).toEqual({ start: 9, end: 15 });
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });
});
