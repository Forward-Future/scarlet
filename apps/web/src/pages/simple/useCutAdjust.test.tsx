// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, makeTrack, type Change, type TimeRange, type Timeline } from "@scarlet/timeline";
import type { CutAdjustOptions } from "../../components/review/TimelineCutTrim";
import type { Call } from "../../lib/passCalls";
import { cutLockText, footageEnds, meetingCuts, useCutAdjust } from "./useCutAdjust";
import { cutsOnVersion } from "./useCallListen";

vi.mock("../../components/transcript/useTranscriptWindow", () => ({ useTranscriptWindow: () => ({ transcripts: [] }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FPS = 30;
/** The working cut: one recording, 200 s of it. */
const working: Timeline = (() => {
  const base = emptyTimeline("prj_test");
  return { ...base, version: "v2", tracks: base.tracks.map(t => t.kind === "video" ? { ...t, clips: [makeMediaClip("med_a", 0, 200, 0, { id: "clip_a" })] } : t) };
})();
/** The version the pass was staged on: five seconds before 100 s were out, and the working cut put them back. */
const stagedOn: Timeline = { ...applyOps(working, [{ op: "rippleDelete", start: 50, end: 55 }]), version: "v1" };

interface Props { call: Partial<Call>; heard: TimeRange; siblings: readonly (TimeRange | undefined)[] | undefined; onDecideCall(choice: "keep" | "cut"): void }

let container: HTMLDivElement;
let root: Root;
let adjust: CutAdjustOptions | undefined;

function Harness({ call, heard, siblings, onDecideCall }: Props) {
  adjust = useCutAdjust({
    projectId: "prj_test", head: "v2", timeline: working, media: [], fps: FPS,
    otherCuts: [], stagedAround: [], setCutSide: () => {}, onAppliedRejected: () => {},
    pass: { id: "chg_pass", fromVersion: "v1" } as Change,
    openCall: { index: 0, start: heard.start, end: heard.end, verdict: "ask", reason: "A retake.", ...call } as Call,
    listening: { changeId: "chg_pass", index: call.index ?? 0, cut: heard, side: "after", take: 0, key: `chg_pass/${call.index ?? 0}` },
    setListening: () => {},
    heard, callTimeline: working, passRemovals: siblings, onDecideCall,
  });
  return null;
}

const render = async (props: Props) => { await act(async () => root.render(<Harness {...props} />)); };

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  adjust = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a waiting call's edges", () => {
  it("keeps the footage when its cut is pulled to nothing, whatever the call proposes", async () => {
    // A call proposes its cut, or, revised, keeping the footage.
    for (const proposes of [undefined, "keep"] as const) {
      const onDecideCall = vi.fn();
      await render({ call: { proposes }, heard: { start: 105, end: 107 }, siblings: [{ start: 105, end: 107 }], onDecideCall });
      expect(adjust?.removeLabel).toBe("Put back");
      expect(adjust?.describeEdge?.("end", 107, 105, { start: 105, end: 105 })?.text).toBe("Put back whole cut");
      act(() => adjust!.onCommit({ start: 105, end: 105 }));
      expect(onDecideCall.mock.calls).toEqual([["keep"]]);
    }
  });

  it("stops short of the pass's next cut where it sits on the working cut, not where it was staged", async () => {
    // Staged on v1: this call at 100–102 and the next cut at 104–106. The working cut put five seconds back before them.
    const placed = cutsOnVersion([{ start: 100, end: 102 }, { start: 104, end: 106 }], stagedOn, working, FPS)!;
    expect(placed).toEqual([{ start: 105, end: 107 }, { start: 109, end: 111 }]);
    await render({ call: {}, heard: placed[0]!, siblings: placed, onDecideCall: vi.fn() });
    expect(adjust?.bounds.maxEnd).toBeCloseTo(109 - 1 / FPS, 6);
  });

  it("don't move while the pass's cuts aren't placed yet, or when the adjacent cut was partly changed", async () => {
    // Unknown where the pass was staged, none of its cuts is placed yet.
    expect(cutsOnVersion([{ start: 100, end: 102 }], undefined, working, FPS)).toBeUndefined();
    await render({ call: {}, heard: { start: 105, end: 107 }, siblings: undefined, onDecideCall: vi.fn() });
    expect(adjust).toBeUndefined();
    // An adjacent cut whose footage was partly altered can't bound the drag, so the edges stay locked.
    await render({ call: {}, heard: { start: 105, end: 107 }, siblings: [{ start: 105, end: 107 }, undefined], onDecideCall: vi.fn() });
    expect(adjust).toBeUndefined();
  });

  it("still moves when a distant cut was altered, or when the next cut was already taken out whole", async () => {
    // Cut 1 bounds the drag at 109 s, so an altered cut 2 further down the timeline cannot be reached and doesn't lock call 0.
    await render({ call: {}, heard: { start: 105, end: 107 }, siblings: [{ start: 105, end: 107 }, { start: 109, end: 111 }, undefined], onDecideCall: vi.fn() });
    expect(adjust?.bounds.maxEnd).toBeCloseTo(109 - 1 / FPS, 6);

    // When another edit already removed the whole next cut (109–111 on working -> join at 109 on afterCut), the join bounds call 0.
    const afterCut: Timeline = { ...applyOps(working, [{ op: "rippleDelete", start: 109, end: 111 }]), version: "v3" };
    const placed = cutsOnVersion([{ start: 105, end: 107 }, { start: 109, end: 111 }], working, afterCut, FPS);
    expect(placed).toEqual([{ start: 105, end: 107 }, { start: 109, end: 109 }]);
  });
});

describe("an applied cut's edges", () => {
  /** One 60 s take; a pass took out 10–12 s and 13–20 s in one batch, leaving a second between its joins at 0:10 and 0:11. */
  const take: Timeline = (() => {
    const base = emptyTimeline("prj_test");
    return { ...base, version: "v1", tracks: base.tracks.map(t => t.kind === "video" ? { ...t, clips: [makeMediaClip("med_a", 0, 60, 0, { id: "clip_a" })] } : t) };
  })();
  const head: Timeline = { ...applyOps(take, [{ op: "rippleDelete", start: 13, end: 20 }, { op: "rippleDelete", start: 10, end: 12 }]), version: "v2" };
  function Applied({ removed, at, otherCuts, timeline = head }: { removed: TimeRange; at: number; otherCuts: TimeRange[]; timeline?: Timeline }) {
    adjust = useCutAdjust({
      projectId: "prj_test", head: "v2", timeline, media: [], fps: FPS, otherCuts, stagedAround: [], setCutSide: () => {}, onAppliedRejected: () => {},
      focusThread: { id: "thr" } as never, cutKey: "cut", appliedCut: removed, beforeTimeline: take,
      reviewingEdit: { changeId: "chg_pass", spot: 1, label: "Cut tangent", range: { start: at, end: at }, at, beforeCut: { version: "v1", removed }, previous: [] } as never,
      setListening: () => {}, onDecideCall: () => {},
    });
    return null;
  }

  it("reach the cut beside them, where the footage between them goes", async () => {
    await act(async () => root.render(<Applied removed={{ start: 13, end: 20 }} at={11} otherCuts={[{ start: 10, end: 12 }]} />));
    expect(adjust?.bounds.minStart).toBeCloseTo(12, 6);
    expect(adjust?.meets?.start?.at).toBeCloseTo(12, 6);
    // A frame is the least that can be left between the two; less than two is a sliver, where the start meets the cut
    // before unless Shift is held.
    expect(adjust?.meets?.start?.short).toBeCloseTo(12 + 1 / FPS, 6);
    expect(adjust?.meets?.start?.sliver).toBeCloseTo(12 + 2 / FPS, 6);
    expect(adjust?.meets?.end).toBeUndefined();
    expect(adjust?.describeEdge?.("start", 13, adjust.meets!.start!.at, { start: adjust.meets!.start!.at, end: 20 })?.text).toBe("Joins the cut before");
    expect(adjust?.describeEdge?.("start", 13, 12.5, { start: 12.5, end: 20 })?.text).toBe("Cut");
    // Each edge says what stops it: the cut it meets before it, and after it the end of the video, past the rest of the take.
    expect(adjust?.stops?.start).toEqual({ at: adjust!.bounds.minStart, why: "Up to the cut before" });
    expect(adjust?.stops?.end).toEqual({ at: adjust!.bounds.maxEnd, why: "Up to the end of the video" });
  });

  it("say what stops an edge that has no cut beside it: the start of the video, or another edit", async () => {
    // The pause's start runs back to the start of the video; its end meets the tangent's join.
    await act(async () => root.render(<Applied removed={{ start: 10, end: 12 }} at={10} otherCuts={[{ start: 13, end: 20 }]} />));
    expect(adjust?.stops?.start?.why).toBe("Up to the start of the video");
    expect(adjust?.stops?.end?.why).toBe("Up to the cut after");
    // A zoom split the take at 0:05: the pause's footage before its join runs back only that far.
    const zoomed: Timeline = { ...head, tracks: head.tracks.map(t => t.kind === "video" ? { ...t, clips: [
      makeMediaClip("med_a", 0, 5, 0, { id: "clip_z" }), { ...t.clips[0]!, id: "clip_rest", timelineIn: 5, sourceIn: 5 }, ...t.clips.slice(1)] } : t) };
    expect(footageEnds(zoomed, 10, FPS)).toEqual({ start: "Up to the edit before", end: "Up to the edit after" });
    expect(footageEnds(head, 10, FPS).start).toBe("Up to the start of the video");
    expect(footageEnds(head, 11, FPS).end).toBe("Up to the end of the video");
  });

  it("keep the edge they share with a cut they met, and move the other", async () => {
    expect(meetingCuts({ start: 12, end: 20 }, [{ start: 10, end: 12 }, { start: 30, end: 31 }], FPS)).toEqual({ lead: 2, trail: 0 });
    expect(meetingCuts({ start: 10, end: 12 }, [{ start: 12, end: 20 }], FPS)).toEqual({ lead: 0, trail: 8 });
  });

  it("still show, dimmed, saying why, when a clip laid across the join keeps them from moving", async () => {
    // A graphic laid over 0:08–0:15 runs across the pause's join at 0:10.
    const graphics = { ...makeTrack("video", "Graphics", "v2"), clips: [makeMediaClip("med_g", 0, 7, 8, { id: "clip_g", label: "Joint statement" })] };
    const over: Timeline = { ...head, tracks: [...head.tracks, graphics] };
    await act(async () => root.render(<Applied removed={{ start: 10, end: 12 }} at={10} otherCuts={[{ start: 13, end: 20 }]} timeline={over} />));
    expect(adjust?.locked).toBe("Can’t drag this cut: “Joint statement” runs across it. Revise (R) to change it.");
    // Nothing moves: the edges are held where they are.
    expect(adjust?.bounds).toEqual({ minStart: 10, maxStart: 10, minEnd: 12, maxEnd: 12 });
    // A cut that moves says nothing of the kind.
    await act(async () => root.render(<Applied removed={{ start: 10, end: 12 }} at={10} otherCuts={[{ start: 13, end: 20 }]} />));
    expect(adjust?.locked).toBeUndefined();
  });

  it("say plainly what holds a cut", () => {
    expect(cutLockText({ why: "transition" })).toBe("Can’t drag this cut: a transition sits on it. Revise (R) to change it.");
    expect(cutLockText({ why: "across", clip: { kind: "caption", id: "c" } as never, track: { kind: "video" } as never }))
      .toBe("Can’t drag this cut: a caption runs across it. Revise (R) to change it.");
    expect(cutLockText({ why: "across", clip: { kind: "media", id: "m" } as never, track: { kind: "audio" } as never }))
      .toBe("Can’t drag this cut: a sound runs across it. Revise (R) to change it.");
  });
});
