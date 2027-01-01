import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest";
import { partedIt } from "../../../test/parts";
import { BUILTIN_TRANSITIONS, ClipMask, Transform, clipEnd, createProject, makeMediaClip, type MediaClip, type Project, type Timeline, type Transition } from "@scarlet/timeline";
import { buildFilterGraph, ffColor, renderFullCached, renderPlaybackSegment, runCapture, segmentKey, type GraphOptions } from "./index.js";
import { planTransitions } from "./transitions.js";
import { resolveFfmpeg } from "./exec.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { segmentTimelines } from "./segmentUtils.js";

/** A full run spreads this file's tests over transitions.part*.test.ts. */
const it = partedIt(vitestIt);

let dir: string;
const size = 64 * 64 * 3;
const project: Project = createProject("Joins", { width: 64, height: 64, fps: 30, aspect: "custom" });
const movie = (id: string) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, duration: 4, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false });
const edit = (clips: MediaClip[]): Timeline => ({ version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
  tracks: [{ id: "video", kind: "video", name: "video", muted: false, hidden: false, clips }] });
/** Red from 0 to 2 s, then blue to 4 s, from the middle of each source so both have footage to spare. */
const join = (transition?: Transition, blueIn = 1) => edit([
  makeMediaClip("red", 1, 3, 0, { id: "red-clip" }),
  makeMediaClip("blue", blueIn, blueIn + 2, 2, { id: "blue-clip", transitionIn: transition }),
]);

/** Every frame of the range as raw RGB, composited as a render composites it. */
async function pictures(timeline: Timeline, range: { start: number; end: number }, extra?: Partial<GraphOptions>) {
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, ...extra });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    return Array.from({ length: stdout.length / size }, (_, frame) => stdout.subarray(frame * size, (frame + 1) * size));
  } finally { await graph.cleanup(); }
}
/** The colour at a point of a frame: r(ed), b(lue), m (a mix of the two), . (black) or ?. */
const at = (frame: Buffer, x: number, y = 32) => {
  const [r, , b] = frame.subarray((y * 64 + x) * 3);
  return r! > 200 && b! < 60 ? "r" : b! > 200 && r! < 60 ? "b" : r! > 70 && b! > 70 ? "m" : r! < 30 && b! < 30 ? "." : "?";
};
const frameAt = async (timeline: Timeline, t: number) => (await pictures(timeline, { start: t, end: t + 1 / 30 }))[0]!;
const fileFrame = async (file: string, time: number) =>
  (await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", String(time), "-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])).stdout;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-transitions-"));
  for (const colour of ["red", "blue"]) {
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}:s=64x64:r=30:d=4`,
      "-f", "lavfi", "-i", `sine=frequency=${colour === "red" ? 400 : 800}:sample_rate=48000:d=4`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(dir, `${colour}.mp4`)]);
  }
  project.media = [movie("red"), movie("blue")].map(asset => ({ ...asset, hasAudio: true }));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe("transitions", () => {
  it("pushes the next picture in from the right across the join, with both pictures on screen at the join", async () => {
    const timeline = join({ type: "push", duration: 1, direction: "left" });
    // Before the transition, red alone; after it, blue alone.
    expect(at(await frameAt(timeline, 1.2), 32)).toBe("r");
    expect(at(await frameAt(timeline, 2.8), 32)).toBe("b");
    // Halfway, at the join: red has gone halfway off to the left and blue has come halfway in from the right.
    const middle = await frameAt(timeline, 2);
    expect([at(middle, 8), at(middle, 56)]).toEqual(["r", "b"]);
    // Pushed right, it is the other way round.
    const right = await frameAt(join({ type: "push", duration: 1, direction: "right" }), 2);
    expect([at(right, 8), at(right, 56)]).toEqual(["b", "r"]);
  });

  it("dissolves one picture into the other and dips through black, and leaves the cut straight without one", async () => {
    expect(at(await frameAt(join({ type: "dissolve", duration: 1, direction: "left" }), 2), 32)).toBe("m");
    const dip = join({ type: "dip", duration: 1, direction: "left" });
    expect(at(await frameAt(dip, 1.98), 32)).toBe(".");
    // Halfway into the dip the red channel is about half-bright. Allow for rounding to a video frame.
    const middle = (32 * 64 + 32) * 3;
    const [red, green, blue] = (await frameAt(dip, 1.75)).subarray(middle, middle + 3);
    expect(red).toBeGreaterThan(95);
    expect(red).toBeLessThan(160);
    expect(Math.max(green!, blue!)).toBeLessThan(15);
    expect(at(await frameAt(join(), 1.98), 32)).toBe("r");
    expect(at(await frameAt(join(), 2), 32)).toBe("b");
  });

  it("runs shorter on the side whose clip has no footage before the join, and says so", async () => {
    // Blue starts at the very top of its source, so the push can only start at the join.
    const timeline = join({ type: "push", duration: 1, direction: "left" }, 0);
    const plan = planTransitions(timeline, new Map(project.media.map(m => [m.id, m])), 30);
    expect(plan.joins).toEqual([expect.objectContaining({ clipId: "blue-clip", at: 2, start: 2, end: 2.5,
      note: expect.stringMatching(/Only 0 s of the next clip's footage before the join and 0\.5 s of the last one's after it, so it runs 0\.5 s/) })]);
    expect(at(await frameAt(timeline, 1.9), 32)).toBe("r");
    const middle = await frameAt(timeline, 2.25);
    expect([at(middle, 8), at(middle, 56)]).toEqual(["r", "b"]);
  });

  it("keeps the join's sound as it was: the layers it adds are picture only", async () => {
    const plan = planTransitions(join({ type: "whip", duration: 0.6, direction: "left" }), new Map(project.media.map(m => [m.id, m])), 30);
    const layers = plan.timeline.tracks[0]!.clips;
    expect(layers.map(c => c.id)).toEqual(["red-clip", "red-clip~transition-out", "blue-clip~transition-in", "blue-clip"]);
    expect(layers.filter(c => plan.layers.has(c.id)).map(c => c.kind === "media" && [c.volume, c.timelineIn, c.sourceIn, c.sourceOut]))
      .toEqual([[0, 2, 3, 3.3], [0, 1.7, 0.7, 1]]);
  });

  it("draws the same frames whether the join's sections are rendered apart or together", async () => {
    for (const type of ["dissolve", "push", "dip", "whip"] as const) {
      const timeline = join({ type, duration: 1, direction: "left" });
      const whole = await pictures(timeline, { start: 1, end: 3 });
      const parts = [...await pictures(timeline, { start: 1, end: 2 }), ...await pictures(timeline, { start: 2, end: 3 })];
      expect(parts.length).toBe(whole.length);
      const differs = parts.map((frame, i) => frame.reduce((most, v, k) => Math.max(most, Math.abs(v - whole[i]![k]!)), 0));
      expect(Math.max(...differs), type).toBeLessThanOrEqual(3);
    }
  });

  it("plays a light leak, film burn or pack from its start where the join is on a section's edge", async () => {
    const pack = path.join(dir, "sweep.mov");
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black@0:s=64x64:r=30:d=1,format=rgba,drawbox=w=32:h=64:color=#00ff00:t=fill:replace=1", "-c:v", "png", pack]);
    const packed = { type: "pack", packId: "txp_sweep", duration: 1, direction: "left" } as const;
    for (const transition of [{ type: "light", duration: 1, direction: "left" }, { type: "burn", duration: 1, direction: "left" },
      { ...packed, packMode: "alpha" }, { ...packed, packMode: "screen" }] as Transition[]) {
      // Both shots are used whole, so nothing of the next one plays before the join, and the first section has only the first shot.
      const plan = planTransitions(edit([
        makeMediaClip("red", 2, 4, 0, { id: "red-clip" }),
        makeMediaClip("blue", 0, 2, 2, { id: "blue-clip", transitionIn: transition }),
      ]), new Map(project.media.map(m => [m.id, m])), 30);
      const extra = { transitions: plan, transitionPacks: { txp_sweep: pack } }, ranges = [{ start: 1, end: 2 }, { start: 2, end: 3 }];
      const whole = await pictures(plan.timeline, { start: 1, end: 3 }, extra);
      const parts: Buffer[] = [];
      for (const [i, part] of segmentTimelines(plan.timeline, ranges).entries()) parts.push(...await pictures(part, ranges[i]!, extra));
      expect(parts.length).toBe(whole.length);
      const wrong = parts.flatMap((frame, i) => frame.some((v, k) => Math.abs(v - whole[i]![k]!) > 3) ? [i] : []);
      expect(wrong, `${transition.type} ${transition.packMode ?? ""}, frames that differ`).toEqual([]);
    }
  });

  it("keeps both sides of a dissolve at a section boundary in exports and playback", async () => {
    const timeline = join({ type: "dissolve", duration: 1, direction: "left" });
    const cache = path.join(dir, "dissolve-sections");
    const file = path.join(dir, "dissolve.mp4");
    const options = { mediaRoot: dir, hwaccel: "none" } as const;
    const pictureAt = async (time: number) => at(await fileFrame(file, time), 32);
    const audio = async () => (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "s16le", "-"])).stdout;

    const result = await renderFullCached(project, timeline, cache, file, { ...options, segmentSeconds: 2, quality: "delivery" });
    expect(result.segments.map(segment => segment.range)).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }]);
    expect(await pictureAt(1.9)).toBe("m");
    expect(await pictureAt(2)).toBe("m");
    const deliveryAudio = await audio();
    await renderFullCached(project, join(), cache, file, { ...options, segmentSeconds: 2, quality: "delivery" });
    expect(await audio()).toEqual(deliveryAudio);
    // If a straight cut was already cached here, adding the dissolve must rerender its picture.
    await renderPlaybackSegment(project, join(), { start: 2, end: 4 }, cache, file, options);
    expect(await pictureAt(0)).toBe("b");
    const playbackAudio = await audio();
    await renderPlaybackSegment(project, timeline, { start: 2, end: 4 }, cache, file, options);
    expect(await pictureAt(0)).toBe("m");
    expect(await audio()).toEqual(playbackAudio);
  });

  it("allows a lower track to show through an incoming dissolve", async () => {
    const base = { id: "base", kind: "color" as const, color: "#ff0000", timelineIn: 0, timelineOut: 4, enabled: true, opacity: 1 };
    const card = { ...base, id: "card", color: "#00ff00", timelineOut: 2, transform: { scale: 0.5 } };
    const timeline = join({ type: "dissolve", duration: 1, direction: "left" });
    const upper = timeline.tracks[0]!;
    timeline.tracks = [{ ...upper, id: "base-track", clips: [base] }, { ...upper, clips: [card, upper.clips[1]!] }];
    expect(at(await frameAt(timeline, 2), 4)).toBe("m");
  });

  it("moves from a colour card that ends at the join, wherever the card is stored on the track", async () => {
    const card = { id: "card", kind: "color" as const, color: "#ff0000", timelineIn: 0, timelineOut: 2, enabled: true, opacity: 1 };
    const blue = makeMediaClip("blue", 1, 3, 2, { id: "blue-clip", transitionIn: { type: "push", duration: 1, direction: "left" } });
    for (const clips of [[card, blue], [blue, card]]) {
      const timeline: Timeline = { ...edit([]), tracks: [{ id: "video", kind: "video", name: "video", muted: false, hidden: false, clips }] };
      const plan = planTransitions(timeline, new Map(project.media.map(m => [m.id, m])), 30);
      expect(plan.joins).toEqual([expect.objectContaining({ clipId: "blue-clip", start: 1.5, end: 2.5, note: undefined })]);
      expect(plan.motions.get("card")).toEqual([expect.objectContaining({ role: "out", type: "push" })]);
      // The card is pushed off to the left as the clip comes in from the right.
      const middle = await frameAt(timeline, 2);
      expect([at(middle, 8), at(middle, 56)]).toEqual(["r", "b"]);
    }
    const dip = { ...edit([]), tracks: [{ id: "video", kind: "video" as const, name: "video", muted: false, hidden: false,
      clips: [card, { ...blue, transitionIn: { type: "dip" as const, duration: 1, direction: "left" as const } }] }] };
    expect(planTransitions(dip, new Map(project.media.map(m => [m.id, m])), 30).joins[0]!.note).toBeUndefined();
    expect(at(await frameAt(dip, 1.98), 32)).toBe(".");
  });

  it("changes the key of the sections it touches and no others", () => {
    const plain = join(), pushed = join({ type: "push", duration: 1, direction: "left" });
    const key = (timeline: Timeline, start: number, end: number) => segmentKey(project, timeline, { start, end }, "preview");
    expect(key(pushed, 0, 1)).toBe(key(plain, 0, 1));
    expect(key(pushed, 3, 4)).toBe(key(plain, 3, 4));
    expect(key(pushed, 1, 2)).not.toBe(key(plain, 1, 2));
    expect(key(pushed, 2, 3)).not.toBe(key(plain, 2, 3));
  });

  it("keeps a section's sliced clips when a full transition plan is supplied", async () => {
    const base = join({ type: "push", duration: 1, direction: "left" });
    const excludedMedia = makeMediaClip("red", 0, 2, 2, { id: "excluded-media" });
    const excludedColor = { id: "excluded-color", kind: "color" as const, color: "#00ff00", timelineIn: 2, timelineOut: 4, enabled: true, opacity: 1 };
    const full: Timeline = {
      ...base,
      tracks: [
        base.tracks[0]!,
        { id: "overlay", kind: "video", name: "overlay", muted: false, hidden: false, clips: [excludedMedia, excludedColor] },
      ],
    };
    const plan = planTransitions(full, new Map(project.media.map(m => [m.id, m])), 30);
    // Keep only the [2, 4] clips from track 0 (dropping track 1 clips that remain on plan.timeline).
    const sliced: Timeline = {
      ...plan.timeline,
      tracks: [
        { ...plan.timeline.tracks[0]!, clips: plan.timeline.tracks[0]!.clips.filter(c => c.id === "red-clip~transition-out" || c.id === "blue-clip") },
        { ...plan.timeline.tracks[1]!, clips: [] },
      ],
    };

    const graph = await buildFilterGraph(project, sliced, { start: 2, end: 4 }, { mediaRoot: dir, pictureOnly: true, transitions: plan });
    try {
      expect(graph.inputs).toEqual([path.join(dir, "red.mp4"), path.join(dir, "blue.mp4")]);
      expect(graph.graph).not.toContain(ffColor("#00ff00"));
      expect(graph.graph.match(/overlay=/g)).toHaveLength(2);
    } finally {
      await graph.cleanup();
    }

    const frames = await pictures(sliced, { start: 2, end: 4 }, { transitions: plan });
    // At t = 2 (frame 0 of [2, 4]), the push motion is halfway across the join.
    expect([at(frames[0]!, 8), at(frames[0]!, 56)]).toEqual(["r", "b"]);
    // After the push ends (t = 2.8, frame 24), only blue remains.
    expect(at(frames[24]!, 32)).toBe("b");
  });

  it("keeps transition layers silent when a transition plan is supplied", async () => {
    const plan = planTransitions(join({ type: "push", duration: 1, direction: "left" }), new Map(project.media.map(m => [m.id, m])), 30);
    const layers = plan.timeline.tracks[0]!.clips
      .filter((c): c is MediaClip => c.kind === "media" && plan.layers.has(c.id))
      .map(c => ({ ...c, volume: 1 }));
    const graph = await buildFilterGraph(project, edit(layers), { start: 1.5, end: 2.5 }, { mediaRoot: dir, transitions: plan });
    try {
      expect(graph.hasAudio).toBe(false);
    } finally {
      await graph.cleanup();
    }
  });

  it("draws a section's transition the same through playback, cached preview and delivery renders", async () => {
    // A clip in another section: each section's graph gets only its own clips, and the picture stays right.
    const elsewhere = { id: "elsewhere", kind: "color" as const, color: "#00ff00", timelineIn: 0, timelineOut: 1, enabled: true, opacity: 1 };
    const timeline = edit([
      makeMediaClip("red", 1, 3, 0, { id: "red-clip" }),
      makeMediaClip("blue", 1, 3, 2, { id: "blue-clip", transitionIn: { type: "dissolve", duration: 1, direction: "left" } }),
      makeMediaClip("red", 1, 3, 4, { id: "red-clip-2" }),
    ]);
    timeline.tracks.push({ id: "overlay", kind: "video", name: "overlay", muted: false, hidden: false, clips: [elsewhere] });
    const options = { mediaRoot: dir, hwaccel: "none" } as const;

    const playbackFile = path.join(dir, "sliced-playback.mp4");
    await renderPlaybackSegment(project, timeline, { start: 2, end: 4 }, path.join(dir, "sliced-playback-cache"), playbackFile, options);
    expect(at(await fileFrame(playbackFile, 0), 32)).toBe("m");

    const runFile = path.join(dir, "sliced-run.mp4");
    const runResult = await renderFullCached(project, timeline, path.join(dir, "sliced-run-cache"), runFile, {
      ...options, quality: "preview", segmentSeconds: 2, exportRange: { start: 2, end: 6 },
    });
    expect(runResult.segments.map(s => s.range)).toEqual([{ start: 2, end: 4 }, { start: 4, end: 6 }]);
    expect(at(await fileFrame(runFile, 0), 32)).toBe("m");

    const deliveryFile = path.join(dir, "sliced-delivery.mp4");
    await renderFullCached(project, timeline, path.join(dir, "sliced-delivery-cache"), deliveryFile, {
      ...options, quality: "delivery", segmentSeconds: 2, exportRange: { start: 2, end: 4 },
    });
    expect(at(await fileFrame(deliveryFile, 0), 32)).toBe("m");
  });

  it("renders pro transitions (slide, zoom, blur, light, burn, wipe, spin) cleanly with no black edge borders", async () => {
    // Slide leaves outgoing red visible on the left while incoming blue glides over from the right.
    const slideMid = await frameAt(join({ type: "slide", duration: 1, direction: "left" }), 2);
    expect([at(slideMid, 8), at(slideMid, 56)]).toEqual(["r", "b"]);

    // Zoom in & zoom out fill every corner with picture (mirrored overscan, zero black pixels).
    for (const direction of ["in", "out"] as const) {
      const zMid = await frameAt(join({ type: "zoom", duration: 1, direction }), 2);
      for (const [x, y] of [[2, 2], [61, 2], [2, 61], [61, 61], [32, 32]] as const) {
        expect(at(zMid, x, y), `zoom ${direction} (${x},${y})`).not.toBe(".");
      }
    }

    // Spin fills corners cleanly via overscan and never leaks black corner triangles.
    const spinMid = await frameAt(join({ type: "spin", duration: 1, direction: "right" }), 2);
    for (const [x, y] of [[2, 2], [61, 2], [2, 61], [61, 61], [32, 32]] as const) {
      expect(at(spinMid, x, y), `spin (${x},${y})`).not.toBe(".");
    }

    // Blur blends outgoing and incoming cleanly at the join.
    expect(at(await frameAt(join({ type: "blur", duration: 1, direction: "left" }), 2), 32)).toBe("m");

    // Diagonal wipe shows incoming blue on the leading edge and outgoing red on the trailing edge.
    const wipeMid = await frameAt(join({ type: "wipe", duration: 1, direction: "left" }), 2);
    expect([at(wipeMid, 4, 32), at(wipeMid, 60, 32)]).toEqual(["r", "b"]);

    // Light leak and film burn brighten the frame at the join (screen-blended warm glow) and work even with 0 handles.
    const lightMid = await frameAt(join({ type: "light", duration: 1, direction: "left" }, 0), 2);
    const burnMid = await frameAt(join({ type: "burn", duration: 1, direction: "left" }, 0), 2);
    const midIdx = (32 * 64 + 32) * 3;
    expect(lightMid[midIdx]!).toBeGreaterThan(150);
    expect(burnMid[midIdx]!).toBeGreaterThan(150);
  });

  it("leaves both pictures whole under a light leak, film burn or pack on a join with no footage to spare", async () => {
    // Red runs to the last frame of its file and blue starts on the first of its own: nothing to lay under a fade.
    const tight = (transition: Transition) => edit([
      makeMediaClip("red", 2, 4, 0, { id: "red-clip" }),
      makeMediaClip("blue", 0, 2, 2, { id: "blue-clip", transitionIn: transition }),
    ]);
    // A corner the glow hardly reaches: blue's own level there, on its first frame and a few on.
    const corner = (frame: Buffer) => frame[(62 * 64 + 1) * 3 + 2]!;
    for (const transition of [{ type: "light", duration: 1, direction: "left" }, { type: "burn", duration: 1, direction: "left" },
      { type: "pack", duration: 1, direction: "left", packId: "missing", packMode: "screen" }] as Transition[]) {
      const timeline = tight(transition);
      expect(planTransitions(timeline, new Map(project.media.map(m => [m.id, m])), 30).joins[0]).toMatchObject({ start: 1.5, end: 2.5 });
      for (const t of [2, 2.1]) expect(corner(await frameAt(timeline, t)), `${transition.type} at ${t}`).toBeGreaterThan(200);
      // Red is whole up to the join too.
      expect(at(await frameAt(timeline, 1.9), 1, 62), transition.type).toMatch(/r|\?/);
    }
  });

  it("keeps the incoming picture's own transparency through its transition, with no jump when it ends", async () => {
    // Blue comes in half see-through. As its transition ends at 2.5 s it is half there, as it is just after.
    const blue = (frame: Buffer) => frame[(32 * 64 + 32) * 3 + 2]!;
    const jumps: Record<string, number> = {};
    for (const type of ["dissolve", "blur", "zoom", "spin", "wipe", "light", "burn"] as const) {
      const timeline = join({ type, duration: 1, direction: type === "zoom" ? "in" : "left" });
      (timeline.tracks[0]!.clips[1] as MediaClip).opacity = 0.5;
      const [ending, after] = [await frameAt(timeline, 2.4), await frameAt(timeline, 2.6)];
      expect(blue(after), type).toBeGreaterThan(100);
      expect(blue(after), type).toBeLessThan(150);
      jumps[type] = Math.abs(blue(ending) - blue(after));
    }
    for (const [type, jump] of Object.entries(jumps)) expect(jump, `${type}: ${JSON.stringify(jumps)}`).toBeLessThan(30);
    // The picture a zoom out leaves keeps its own too: half see-through red is as red just into the zoom as before it.
    const leaving = join({ type: "zoom", duration: 1, direction: "out" });
    (leaving.tracks[0]!.clips[0] as MediaClip).opacity = 0.5;
    const red = async (time: number) => (await frameAt(leaving, time))[(32 * 64 + 32) * 3]!;
    expect(await red(1.4)).toBeGreaterThan(100);
    expect(await red(1.4)).toBeLessThan(150);
    expect(Math.abs(await red(1.6) - await red(1.4))).toBeLessThan(30);
  });

  // Renders both pictures and four transitions: on a Windows runner the file took 169 s, and this went past 60 s.
  it("zooms and spins about the middle of each picture, at the size its clip shows it", async () => {
    // Red and blue again, each with a white square in its middle.
    for (const colour of ["red", "blue"]) {
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=${colour}:s=64x64:r=30:d=4,drawbox=x=24:y=24:w=16:h=16:color=white:t=fill`,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, `${colour}-mark.mp4`)]);
    }
    project.media.push(movie("red-mark"), movie("blue-mark"));
    const shown = (scale: number) => ({ x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
    const marked = (transition: Transition, scale = 1) => edit([
      makeMediaClip("red-mark", 1, 3, 0, { id: "red-clip", transform: shown(scale) }),
      makeMediaClip("blue-mark", 1, 3, 2, { id: "blue-clip", transitionIn: transition, transform: shown(scale) }),
    ]);
    /** The middle of the white in a frame, weighed by how bright it is: only the squares have any green. */
    const white = (frame: Buffer) => {
      let sum = 0, x = 0, y = 0;
      for (let i = 0; i < 64 * 64; i++) { const g = frame[i * 3 + 1]!; sum += g; x += g * (i % 64); y += g * Math.floor(i / 64); }
      return { x: x / sum, y: y / sum };
    };
    const apart = (a: Buffer, b: Buffer) => a.reduce((most, v, k) => Math.max(most, Math.abs(v - b[k]!)), 0);
    const kinds = [["zoom", "in"], ["zoom", "out"], ["spin", "right"]] as const;

    // The pictures grow and shrink by up to a half through the transition, and their squares never leave the middle,
    // whether its section starts before it or partway through it.
    const off: Record<string, number> = {}, split: Record<string, number> = {};
    for (const [type, direction] of kinds) {
      const timeline = marked({ type, duration: 1, direction });
      const whole = await pictures(timeline, { start: 1, end: 3 });
      const parts = [...await pictures(timeline, { start: 1, end: 2 }), ...await pictures(timeline, { start: 2, end: 3 })];
      const furthest = (frames: Buffer[]) => Math.max(...frames.map(white).map(middle => Math.max(Math.abs(middle.x - 31.5), Math.abs(middle.y - 31.5))));
      off[`${type} ${direction}`] = Math.round(Math.max(furthest(whole), furthest(parts)) * 10) / 10;
      split[`${type} ${direction}`] = Math.max(...whole.map((frame, i) => apart(frame, parts[i]!)));
    }
    for (const [kind, distance] of Object.entries(off)) expect(distance, `${kind}: ${JSON.stringify(off)}`).toBeLessThanOrEqual(1);
    for (const [kind, most] of Object.entries(split)) expect(most, `${kind}: ${JSON.stringify(split)}`).toBeLessThanOrEqual(8);

    // A clip shown at half size, or punched in to one and a half, is that size through the section its transition
    // is in: the frames either side of the transition are the frames drawn without it, but for the colour at an
    // edge, which a blurred transition's finer colour sampling draws a shade apart (up to 26 of 255, with FFmpeg 9.1; the wrong size is 255).
    const resized: Record<string, number> = {};
    for (const [type, direction] of kinds) {
      for (const scale of [0.5, 1.5]) {
        const timeline = marked({ type, duration: 1, direction }, scale);
        const before = (await pictures(timeline, { start: 1, end: 2 }))[6]!;
        const after = (await pictures(timeline, { start: 2, end: 3 }))[24]!;
        resized[`${type} ${direction} at ${scale}`] = Math.max(apart(before, await frameAt(timeline, 1.2)), apart(after, await frameAt(timeline, 2.8)));
      }
      // At half size the picture also stays inside its own half of the frame while it moves.
      const moving = await frameAt(marked({ type, duration: 1, direction }, 0.5), 2);
      expect([at(moving, 2, 2), at(moving, 61, 61)], `${type} ${direction}`).toEqual([".", "."]);
      const middle = white(moving);
      expect(Math.max(Math.abs(middle.x - 31.5), Math.abs(middle.y - 31.5)), `${type} ${direction}`).toBeLessThanOrEqual(1);
    }
    for (const [kind, most] of Object.entries(resized)) expect(most, `${kind}: ${JSON.stringify(resized)}`).toBeLessThanOrEqual(28);
  }, 180_000);

  it("leaves every frame in its place around a zoom or a spin, on footage whose clock counts frames at 29.97", async () => {
    // Each frame a shade lighter than the one before, in a file timed in frames of 1001/30000 s: a frame shown a
    // tick early or late is four levels off.
    const rate = 30000 / 1001;
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black:s=64x64:r=30000/1001:d=2,geq=lum='16+4*N':cb=128:cr=128", "-c:v", "mpeg4", "-q:v", "2", path.join(dir, "shades.avi")]);
    const broadcast: Project = createProject("Broadcast", { width: 64, height: 64, fps: rate, aspect: "custom" });
    broadcast.media = [{ id: "shades", kind: "video", name: "shades", path: "shades.avi", duration: 2, fps: rate, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
    const shade = async (timeline: Timeline, from: number, to: number) => {
      const graph = await buildFilterGraph(broadcast, timeline, { start: from / rate, end: to / rate }, { mediaRoot: dir, pictureOnly: true });
      try {
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
        return Array.from({ length: stdout.length / (64 * 64) }, (_, frame) => stdout[frame * 64 * 64 + 32 * 64 + 32]!);
      } finally { await graph.cleanup(); }
    };
    for (const type of ["zoom", "spin"] as const) {
      // Two takes of 30 frames, joined by a transition ten frames long.
      const timeline = { ...edit([
        makeMediaClip("shades", 0, 30 / rate, 0, { id: "first" }),
        makeMediaClip("shades", 30 / rate, 60 / rate, 30 / rate, { id: "second", transitionIn: { type, duration: 10 / rate, direction: type === "zoom" ? "in" : "left" } }),
      ]), projectId: broadcast.id };
      // Frames 10 and 50 are clear of the transition, in sections that hold it.
      const [early] = await shade(timeline, 10, 11), [late] = await shade(timeline, 50, 51);
      const sections = [...await shade(timeline, 0, 30), ...await shade(timeline, 30, 60)];
      expect([sections.length, Math.abs(sections[10]! - early!) <= 1, Math.abs(sections[50]! - late!) <= 1], `${type}: ${sections[10]} for ${early}, ${sections[50]} for ${late}`)
        .toEqual([60, true, true]);
    }
  });

  it.each([24, 30, 60])("shows nothing of the next picture on the first frame of a transition and all of it on the first one after, at %s frames a second", async fps => {
    // A phone's recordings, whose clock counts 600ths of a second.
    for (const colour of ["red", "blue"]) await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-i", path.join(dir, `${colour}.mp4`), "-an", "-c", "copy", "-video_track_timescale", "600", path.join(dir, `${colour}-phone.mov`)]);
    const own: Project = { ...project, settings: { ...project.settings, fps }, media: project.media.map(m => ({ ...m, path: `${m.id}-phone.mov`, hasAudio: false })) };
    const media = new Map(own.media.map(m => [m.id, m]));
    // Joins on frames whose times have no exact number of seconds, some a little under them when written to six places and
    // some a little over, and some with the transition's start between two frames.
    const lengths = [38, 26, 31, 20].map(n => n * Math.ceil(fps / 30)), frames = lengths.reduce((a, b) => a + b);
    const wrong: string[] = [], matte = path.join(dir, "matte.mp4");
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=0.5", matte]);
    const styles: Transition[] = [...BUILTIN_TRANSITIONS.map(({ id: type, defaultDuration: duration }) => ({ type, duration, direction: "left" as const })),
      { type: "pack", packId: "txp_matte", packMode: "luma", duration: 0.5, direction: "left" }];
    for (const style of styles) {
      const clips: MediaClip[] = [];
      let begins = 0;
      for (const [i, length] of lengths.entries()) {
        clips.push(makeMediaClip(i % 2 ? "blue" : "red", 1, 1 + length / fps, begins / fps, { id: `clip-${i}`,
          transitionIn: i ? style : undefined }));
        begins += length;
      }
      const timeline = edit(clips), { joins } = planTransitions(timeline, media, fps);
      const graph = await buildFilterGraph(own, timeline, { start: 0, end: frames / fps }, { mediaRoot: dir, pictureOnly: true, transitionPacks: { txp_matte: matte } });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
      expect([stdout.length / size, joins.length]).toEqual([frames, 3]);
      const shown = (time: number) => { const n = Math.ceil(time * fps - 1e-4); return at(stdout.subarray(n * size, (n + 1) * size), 32); };
      for (const [i, { start, end }] of joins.entries()) {
        const got = shown(start) + shown(end), due = i % 2 ? "br" : "rb";
        if (got !== due) wrong.push(`${style.type} at join ${i + 1}: ${got} for ${due}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("draws a dip the same frame for frame when a section starts partway through it, on footage whose clock counts frames", async () => {
    // Each frame a shade lighter than the one before, in files timed in whole frames: a frame shown a tick early is
    // four levels off, before the dip's own fade is counted.
    const apart: string[] = [];
    for (const [name, r, rate] of [["30", "30", 30], ["29.97", "30000/1001", 30000 / 1001], ["23.976", "24000/1001", 24000 / 1001]] as const) {
      const file = `shades-${name}.avi`;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=black:s=64x64:r=${r}:d=2,geq=lum='16+4*N':cb=128:cr=128`, "-c:v", "mpeg4", "-q:v", "2", path.join(dir, file)]);
      const timed: Project = createProject("Timed", { width: 64, height: 64, fps: rate, aspect: "custom" });
      timed.media = [{ id: "shades", kind: "video", name: "shades", path: file, duration: 2, fps: rate, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
      // Two takes of 24 frames, joined by a dip ten frames long: five down to black, five up from it.
      const timeline = { ...edit([
        makeMediaClip("shades", 0, 24 / rate, 0, { id: "first" }),
        makeMediaClip("shades", 24 / rate, 48 / rate, 24 / rate, { id: "second", transitionIn: { type: "dip", duration: 10 / rate, direction: "left" } }),
      ]), projectId: timed.id };
      const shade = async (from: number, to: number) => {
        const graph = await buildFilterGraph(timed, timeline, { start: from / rate, end: to / rate }, { mediaRoot: dir, pictureOnly: true });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]);
          return Array.from({ length: stdout.length / (64 * 64 * 1.5) }, (_, frame) => stdout[frame * 64 * 64 * 1.5 + 32 * 64 + 32]!);
        } finally { await graph.cleanup(); }
      };
      const whole = await shade(12, 36);
      // Sections that start two frames into the way down and two frames into the way up.
      const parts = [...await shade(12, 21), ...await shade(21, 26), ...await shade(26, 36)];
      expect(parts.length, name).toBe(whole.length);
      // The dip is there: black at the join, and the footage as it is either side of it.
      expect([whole[0]! > 40, whole[12]! < 20, whole[23]! > 140], `${name}: ${whole.join(" ")}`).toEqual([true, true, true]);
      // Frame 32 is clear of the dip, in a section that starts inside it: it is the footage's own frame 32.
      expect(Math.abs(parts[20]! - (16 + 4 * 32)), `${name}: ${parts[20]}`).toBeLessThanOrEqual(1);
      whole.forEach((level, i) => { if (Math.abs(level - parts[i]!) > 1) apart.push(`${name} frame ${12 + i}: ${parts[i]} for ${level}`); });
    }
    expect(apart).toEqual([]);
  });

  it.each(["alpha", "screen", "luma"] as const)("plays an imported %s pack one picture after another where a section starts partway through it, and pauses on the same ones", async packMode => {
    // Fifteen pictures, each a bar four columns wider than the one before. In half a second they start half way between
    // two frames of the video, and here come a tick early, as a program that rounds down writes them. In a whole one each
    // stays for two frames, and here the file's clock ticks once for each.
    for (const [duration, clock] of [[0.5, ["-fps_mode", "passthrough", "-enc_time_base", "1:15360", "-bsf:v", "setts=ts=TS-gt(N\\,0)"]], [1, ["-video_track_timescale", "15"]]] as const) {
      const pack = path.join(dir, `steps-${packMode}-${duration}.mov`), bar = "'if(lt(X,4*(N+1)),255,0)'", stays = duration * 2;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=64x64:r=${15 / duration}:d=${duration},` +
        (packMode === "alpha" ? `format=rgba,geq=r=0:g=255:b=0:a=${bar}` : `format=rgb24,geq=r=${bar}:g=${bar}:b=${bar}`), "-c:v", "png", ...clock, pack]);
      const plan = planTransitions(join({ type: "pack", duration, direction: "left", packId: "txp_steps", packMode }), new Map(project.media.map(m => [m.id, m])), 30);
      const extra = { transitions: plan, transitionPacks: { txp_steps: pack } };
      /** Which of the pack's pictures each frame shows. */
      const steps = (frames: Buffer[]) => frames.map(frame => Array.from({ length: 64 }, (_, x) => (32 * 64 + x) * 3)
        .filter(o => packMode === "luma" ? frame[o + 2]! > frame[o]! : frame[o + 1]! > 128).length / 4);
      /** All 120 frames, drawn in sections that start at these. */
      const shown = async (...starts: number[]) => {
        const ranges = starts.map((from, i) => ({ start: from / 30, end: (starts[i + 1] ?? 120) / 30 })), frames: Buffer[] = [];
        for (const [i, part] of segmentTimelines(plan.timeline, ranges).entries()) frames.push(...await pictures(part, ranges[i]!, extra));
        return steps(frames);
      };
      const first = duration === 1 ? 45 : 53, after = packMode === "luma" ? 16 : 0;
      const all = Array.from({ length: 120 }, (_, frame) => frame < first ? 0 : frame < first + 15 * stays ? Math.floor((frame - first) / stays) + 1 : after);
      expect(await shown(0), `${duration} s`).toEqual(all);
      for (const start of [58, 60, 63]) {
        expect(await shown(0, start), `${duration} s, a section from frame ${start}`).toEqual(all);
        expect(steps(await pictures(plan.timeline, { start: start / 30, end: (start + 1) / 30 }, { ...extra, singleFrame: true })), `${duration} s, paused on frame ${start}`).toEqual([all[start]]);
      }
    }
  });

  it.each(["alpha", "screen", "luma"] as const)("draws a slow %s pack to the last frame of a section that starts in the middle of one of its pictures", async packMode => {
    // Twelve pictures over two seconds, so each stays for five frames, a bar four columns wider than the one before.
    const pack = path.join(dir, `slow-${packMode}.mov`), bar = "'if(lt(X,4*(N+1)),255,0)'";
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=12:d=1," +
      (packMode === "alpha" ? `format=rgba,geq=r=0:g=255:b=0:a=${bar}` : `format=rgb24,geq=r=${bar}:g=${bar}:b=${bar}`), "-c:v", "png", pack]);
    const plan = planTransitions(join({ type: "pack", duration: 2, direction: "left", packId: "txp_slow", packMode }), new Map(project.media.map(m => [m.id, m])), 30);
    const wrong: string[] = [];
    for (const [from, to] of [[33, 41], [38, 46], [42, 81], [64, 66]] as const) {
      const range = { start: from / 30, end: to / 30 }, [part] = segmentTimelines(plan.timeline, [range]);
      const shown = (await pictures(part!, range, { transitions: plan, transitionPacks: { txp_slow: pack } })).map(frame => Array.from({ length: 64 }, (_, x) => (32 * 64 + x) * 3)
        .filter(o => packMode === "luma" ? frame[o + 2]! > frame[o]! : frame[o + 1]! > 128).length / 4);
      const meant = Array.from({ length: to - from }, (_, i) => Math.floor((from + i - 30) / 5) + 1);
      if (shown.join() !== meant.join()) wrong.push(`frames ${from} to ${to}: ${shown.join(" ")}, for ${meant.join(" ")}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(["alpha", "screen"] as const)("keeps an imported %s pack on the last frame its transition runs into, in a video at 25 frames a second", async packMode => {
    // Half a second over the join at 2 s ends a quarter of the way into frame 56.
    const pack = path.join(dir, `lit-${packMode}.mov`), video: Project = { ...project, settings: { ...project.settings, fps: 25 } };
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=0x00ff00:s=64x64:r=30:d=1,format=${packMode === "alpha" ? "rgba" : "rgb24"}`, "-c:v", "png", pack]);
    const timeline = join({ type: "pack", duration: 0.5, direction: "left", packId: "txp_lit", packMode });
    const last = await Promise.all([40, 50].map(async from => {
      const graph = await buildFilterGraph(video, timeline, { start: from / 25, end: 60 / 25 }, { mediaRoot: dir, pictureOnly: true, transitionPacks: { txp_lit: pack } });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
      return Array.from({ length: 60 - from }, (_, i) => stdout[i * size + 1]! > 128 ? from + i : 0).findLast(Boolean);
    }));
    expect(last).toEqual([56, 56]);
  });

  it("keeps the incoming picture's own transparency inside a luma matte pack, with no jump at the join or when the pack ends", async () => {
    // A matte that wipes in from the left: white up to a column that crosses the picture as the pack plays.
    const matte = path.join(dir, "matte-wipe.mp4");
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black:s=64x64:r=30:d=1,geq=lum='if(lt(X,64*N/29),255,0)':cb=128:cr=128", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", matte]);
    const transitionPacks = { txp_wipe: matte };
    const timeline = join({ type: "pack", duration: 1, direction: "left", packId: "txp_wipe", packName: "Wipe", packMode: "luma" });
    const shots = (range: { start: number; end: number }) => pictures(timeline, range, { transitionPacks });
    /** How blue the picture is near its left edge, which the matte shows from 1.6 s on, and at its right edge, which it shows last, from 2.43 s. */
    const blue = async (time: number) => { const [frame] = await shots({ start: time, end: time + 1 / 30 }); return [frame![(32 * 64 + 4) * 3 + 2]!, frame![(32 * 64 + 60) * 3 + 2]!]; };
    const times = [1.7, 2, 2.2, 2.4, 2.6];
    // Opaque, blue is all there wherever the matte has got to, before the join, on it and after it.
    const solid = await Promise.all(times.map(blue));
    expect(solid.map(([left, right]) => [left! > 230, right! > 230]), JSON.stringify(solid)).toEqual([[true, false], [true, false], [true, false], [true, false], [true, true]]);
    // Half see-through, it is half there after the pack, and as much inside the matte all the way through the pack.
    (timeline.tracks[0]!.clips[1] as MediaClip).opacity = 0.5;
    const half = await Promise.all(times.map(blue));
    const after = half[4]![0]!;
    expect(after).toBeGreaterThan(100);
    expect(after).toBeLessThan(150);
    expect(Math.max(...half.map(([left]) => Math.abs(left! - after))), `left edge at ${times.join(", ")} s: ${half.map(([left]) => left).join(", ")}`).toBeLessThan(30);
    expect(half.map(([, right]) => right! < 30 ? "red" : Math.abs(right! - after) < 30 ? "half" : right), JSON.stringify(half)).toEqual(["red", "red", "red", "red", "half"]);
    // Sections that start before the join and after it, partway through the pack, draw the frames the whole does.
    const whole = await shots({ start: 1, end: 3 });
    const parts = [...await shots({ start: 1, end: 1.8 }), ...await shots({ start: 1.8, end: 2.2 }), ...await shots({ start: 2.2, end: 3 })];
    expect(parts.length).toBe(whole.length);
    const apart = parts.map((frame, i) => frame.reduce((most, v, k) => Math.max(most, Math.abs(v - whole[i]![k]!)), 0));
    expect(Math.max(...apart), `frames apart: ${apart.map((most, i) => most > 4 ? i : -1).filter(i => i >= 0).join(" ")}`).toBeLessThanOrEqual(4);
  });

  it("renders new stylized transitions deterministically across split section boundaries", async () => {
    for (const type of ["slide", "zoom", "blur", "light", "burn", "wipe", "spin"] as const) {
      const timeline = join({ type, duration: 1, direction: type === "zoom" ? "in" : "left" });
      const whole = await pictures(timeline, { start: 1, end: 3 });
      const parts = [...await pictures(timeline, { start: 1, end: 2 }), ...await pictures(timeline, { start: 2, end: 3 })];
      expect(parts.length).toBe(whole.length);
      const differs = parts.map((frame, i) => frame.reduce((most, v, k) => Math.max(most, Math.abs(v - whole[i]![k]!)), 0));
      expect(Math.max(...differs), type).toBeLessThanOrEqual(4);
    }
  });

  it("composites imported transition packs in screen, alpha, and luma modes", async () => {
    const screenPack = path.join(dir, "flash-screen.mp4");
    const lumaPack = path.join(dir, "matte-luma.mp4");
    const alphaPack = path.join(dir, "swipe-alpha.mov");
    // Screen pack: bright green flash at full intensity.
    await runCapture("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#00ff00:s=64x64:r=30:d=1",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", screenPack]);
    // Luma matte: left half white (incoming), right half black (outgoing).
    await runCapture("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=1,geq=lum='if(lt(X,32),255,0)':cb=128:cr=128",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", lumaPack]);
    // Alpha overlay: opaque green graphic (ProRes 4444 / PNG in MOV with alpha).
    await runCapture("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#00ff00:s=64x64:r=30:d=1,format=rgba",
      "-c:v", "png", alphaPack]);
    const transitionPacks = { txp_screen: screenPack, txp_luma: lumaPack, txp_alpha: alphaPack };

    // Screen mode works even with 0 handles and lifts green channel at join.
    const screenFrame = await frameAt(
      join({ type: "pack", duration: 1, direction: "left", packId: "txp_screen", packName: "Flash", packMode: "screen" }, 0),
      2,
    ).catch(() => undefined);
    expect(screenFrame).toBeDefined(); // falls back cleanly if pack map omitted
    const screenWithPack = (await pictures(
      join({ type: "pack", duration: 1, direction: "left", packId: "txp_screen", packName: "Flash", packMode: "screen" }, 0),
      { start: 2, end: 2 + 1 / 30 },
      { transitionPacks },
    ))[0]!;
    expect(screenWithPack[(32 * 64 + 32) * 3 + 1]!).toBeGreaterThan(200);

    // A restored copy has its own pack. It renders the same frames offline, even with a conflicting library entry.
    const restored = join({ type: "pack", duration: 1, direction: "left", packId: "txp_screen", packName: "Flash", packMode: "screen" }, 0);
    const privatePacks = path.join(dir, ".scarlet-transitions");
    await fs.mkdir(privatePacks);
    await fs.copyFile(screenPack, path.join(privatePacks, "txp_screen.mp4"));
    expect(await frameAt(restored, 2)).toEqual(screenWithPack);
    expect((await pictures(restored, { start: 2, end: 2 + 1 / 30 }, { transitionPacks: { txp_screen: lumaPack } }))[0]).toEqual(screenWithPack);
    await fs.rm(privatePacks, { recursive: true });
    expect(await frameAt(restored, 2)).toEqual(screenFrame);

    // Alpha overlay covers join cleanly with green pixels.
    const alphaWithPack = (await pictures(
      join({ type: "pack", duration: 1, direction: "left", packId: "txp_alpha", packName: "Swipe", packMode: "alpha" }, 0),
      { start: 2, end: 2 + 1 / 30 },
      { transitionPacks },
    ))[0]!;
    expect(alphaWithPack[(32 * 64 + 32) * 3 + 1]!).toBeGreaterThan(200);

    // Luma matte reveals incoming blue on left (white matte) and keeps outgoing red on right (black matte).
    const lumaWithPack = (await pictures(
      join({ type: "pack", duration: 1, direction: "left", packId: "txp_luma", packName: "Matte", packMode: "luma" }),
      { start: 2, end: 2 + 1 / 30 },
      { transitionPacks },
    ))[0]!;
    expect([at(lumaWithPack, 8), at(lumaWithPack, 56)]).toEqual(["b", "r"]);

    // A clip shown at half size takes the matte at its own size: the left half of the small picture is blue, the
    // right half red, and the frame round it stays black.
    const shown = (scale: number) => ({ x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
    const small = edit([
      makeMediaClip("red", 1, 3, 0, { id: "red-clip", transform: shown(0.5) }),
      makeMediaClip("blue", 1, 3, 2, { id: "blue-clip", transform: shown(0.5),
        transitionIn: { type: "pack", duration: 1, direction: "left", packId: "txp_luma", packName: "Matte", packMode: "luma" } }),
    ]);
    const smallMatte = (await pictures(small, { start: 2, end: 2 + 1 / 30 }, { transitionPacks }))[0]!;
    expect([at(smallMatte, 4), at(smallMatte, 22), at(smallMatte, 42), at(smallMatte, 60)]).toEqual([".", "b", "r", "."]);
  });

  it("plays an imported pack on two tracks that change picture at the same moment", async () => {
    // A picture-in-picture that cuts with the picture under it. The second track to use a pack was given the first
    // video in its place, which covered everything, and where that video isn't the frame's size nothing could be drawn.
    for (const packMode of ["alpha", "screen"] as const) {
      // Green down the left half, and nothing on the right.
      const pack = path.join(dir, `left-${packMode}.mov`);
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=black@0:s=64x64:r=30:d=1,format=rgba,drawbox=w=32:h=64:color=#00ff00:t=fill:replace=1`, "-c:v", "png", pack]);
      const cut = (packId: string, scale: number) => [
        makeMediaClip("red", 1, 3, 0, { id: `red-${scale}`, transform: { x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
        makeMediaClip("blue", 1, 3, 2, { id: `blue-${scale}`, transform: { x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
          transitionIn: { type: "pack", duration: 1, direction: "left", packId, packName: "Swipe", packMode } }),
      ];
      const timeline = (upper: string): Timeline => {
        const lower = edit(cut("txp_one", 1));
        return { ...lower, tracks: [...lower.tracks, { ...lower.tracks[0]!, id: "inset", name: "inset", clips: cut(upper, 0.5) }] };
      };
      // At the size of the footage, and at half of it as a preview is drawn. A second name for the file is a second pack.
      for (const canvas of [64, 32]) {
        const drawn = (upper: string) => pictures(timeline(upper), { start: 1.4, end: 2.6 }, { width: canvas, height: canvas, transitionPacks: { txp_one: pack, txp_two: pack } });
        const [same, apart] = [Buffer.concat(await drawn("txp_one")), Buffer.concat(await drawn("txp_two"))];
        const frame = canvas * canvas * 3;
        expect(same.length, packMode).toBe(36 * frame);
        const wrong = Array.from({ length: 36 }, (_, i) => i).filter(i => !same.subarray(i * frame, (i + 1) * frame).equals(apart.subarray(i * frame, (i + 1) * frame)));
        expect(wrong, `${packMode} pack at ${canvas} px, frames that differ`).toEqual([]);
        // On the left, the pack over the picture and over the inset. On the right, both as they are.
        const green = (x: number) => same[9 * frame + (canvas / 2 * canvas + x * canvas / 64) * 3 + 1]! > 200;
        expect([4, 24, 40, 60].map(green), `${packMode} pack at ${canvas} px`).toEqual([true, true, false, false]);
      }
    }
  });

  it("draws again only the sections a pack plays in when it is deleted, and when it gets here late", async () => {
    const root = path.join(dir, "library"), mediaRoot = path.join(root, "projects", "one", "media"), packs = path.join(root, "transitions");
    await fs.mkdir(mediaRoot, { recursive: true });
    await fs.mkdir(packs);
    for (const colour of ["red", "blue"]) await fs.copyFile(path.join(dir, `${colour}.mp4`), path.join(mediaRoot, `${colour}.mp4`));
    const green = path.join(dir, "green.mov");
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=#00ff00:s=64x64:r=30:d=1,format=rgba", "-c:v", "png", green]);
    // Five seconds in sections of one. The pack plays from 1.5 to 2.5 s, or its join has a short fade there.
    const timeline = edit([makeMediaClip("red", 0, 2, 0, { id: "red-clip" }), makeMediaClip("blue", 1, 4, 2, { id: "blue-clip",
      transitionIn: { type: "pack", duration: 1, direction: "left", packId: "txp_swipe", packName: "Swipe", packMode: "alpha" } })]);
    const swipe = path.join(packs, "txp_swipe.mov");
    const list = (...ids: string[]) => fs.writeFile(path.join(packs, "index.json"), JSON.stringify(ids.map(id => ({ id, path: `${id}.mov` }))));
    // Written anew: on Windows a copy keeps the time of its original, and a pack from the same time is the same pack.
    const arrives = async () => { await fs.writeFile(swipe, await fs.readFile(green)); await list("txp_swipe"); };
    const goes = async () => { await fs.rm(swipe, { force: true }); await list(); };
    /** `meanwhile`: once the sections have their names, before any is drawn. */
    const draw = async (meanwhile?: () => Promise<void>) => {
      const file = path.join(root, "out.mp4");
      const { rendered, reused, warnings } = await renderFullCached(project, timeline, path.join(root, "sections"), file, { mediaRoot, hwaccel: "none", segmentSeconds: 1, beforePictureBatch: meanwhile });
      const [, g] = (await fileFrame(file, 2.2)).subarray((32 * 64 + 32) * 3);
      return { rendered, reused, pack: g! > 200, said: warnings.filter(warning => warning.includes("txp_swipe")).length };
    };
    // Listed without its file. A section is drawn as it was named, so a pack that gets here meanwhile plays from the next
    // time on.
    await list("txp_swipe");
    const fileless = await draw(arrives);
    const here = await draw(), again = await draw();
    await goes();
    const deleted = await draw();
    // Back, and deleted while the video is drawn.
    await arrives();
    const going = await draw(goes), gone = await draw();
    const kept = { rendered: 0, reused: 5, said: 0 };
    expect({ fileless, here, again, deleted, going, gone }).toEqual({
      fileless: { rendered: 5, reused: 0, pack: false, said: 1 },
      here: { rendered: 2, reused: 3, pack: true, said: 0 },
      again: { ...kept, pack: true },
      deleted: { ...kept, pack: false },
      going: { rendered: 2, reused: 3, pack: false, said: 1 },
      gone: { ...kept, pack: false },
    });
  });
});

describe("takes on a clock that counts frames", () => {
  it("plays each take from its own first frame to its last after a straight cut, on footage whose clock counts frames", async () => {
    // The shades again. A take placed a hair under a whole frame of its file's clock played a frame early, a shade
    // lighter all through, and left its last frame empty.
    // An ordinary movie's clock can count frames too, where its own app wrote it so.
    const wrong: string[] = [], movie = (rate: number) => ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", "-video_track_timescale", String(rate)];
    for (const [name, r, rate, encode = ["-c:v", "mpeg4", "-q:v", "2"], ending = "avi"] of [["30", "30", 30], ["29.97", "30000/1001", 30000 / 1001], ["23.976", "24000/1001", 24000 / 1001],
      ["24", "24", 24, movie(24), "mp4"], ["30", "30", 30, movie(30), "mov"], ["60", "60", 60, movie(60), "mp4"]] as const) {
      const file = `shades-${name}.${ending}`;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=black:s=64x64:r=${r}:d=2,geq=lum='16+4*N':cb=128:cr=128`, ...encode, path.join(dir, file)]);
      const timed: Project = createProject("Timed", { width: 64, height: 64, fps: rate, aspect: "custom" });
      timed.media = [{ id: "shades", kind: "video", name: "shades", path: file, duration: 2, fps: rate, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
      for (const cut of [4, 5, 6, 7, 12, 14, 22]) {
        // The file's first frames up to the cut, then eight of its frames from the tenth on.
        const timeline = { ...edit([
          makeMediaClip("shades", 0, cut / rate, 0, { id: "first" }),
          makeMediaClip("shades", 10 / rate, 18 / rate, cut / rate, { id: "second" }),
        ]), projectId: timed.id };
        const graph = await buildFilterGraph(timed, timeline, { start: 0, end: (cut + 8) / rate }, { mediaRoot: dir, pictureOnly: true });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
          const shown = Array.from({ length: stdout.length / (64 * 64) }, (_, frame) => stdout[frame * 64 * 64 + 32 * 64 + 32]!);
          const meant = Array.from({ length: cut + 8 }, (_, frame) => Math.round(4 * (frame < cut ? frame : 10 + frame - cut) * 255 / 219));
          if (shown.length !== meant.length || shown.some((level, frame) => Math.abs(level - meant[frame]!) > 2)) wrong.push(`${name} ${ending} cut at frame ${cut}: ${shown.join(" ")}, for ${meant.join(" ")}`);
        } finally { await graph.cleanup(); }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(["avi", "mov"])("plays an imported animation from its first frame to its last wherever it is laid, in an .%s file whose clock counts frames", async ending => {
    const wrong: string[] = [];
    for (const rate of [24, 30]) {
      const file = `logo-${rate}.${ending}`;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=64x64:r=${rate}:d=1,format=rgba,geq=r='40+16*N':g='40+16*N':b='40+16*N':a=255`,
        "-frames:v", "12", ...ending === "avi" ? ["-c:v", "png"] : ["-c:v", "qtrle", "-video_track_timescale", String(rate)], path.join(dir, file)]);
      const timed: Project = createProject("Timed", { width: 64, height: 64, fps: rate, aspect: "custom" }), probe = await probeMedia(path.join(dir, file));
      timed.media = [{ id: "logo", kind: "graphic", name: "logo", path: file, ...probeToAssetFields(probe), previewClock: probe.previewClock }];
      for (const at of [1, 2, 5, 7, 14, 29]) {
        const timeline = { ...edit([makeMediaClip("logo", 0, 12 / rate, at / rate, { id: "logo" })]), projectId: timed.id };
        const graph = await buildFilterGraph(timed, timeline, { start: 0, end: (at + 14) / rate }, { mediaRoot: dir, pictureOnly: true });
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
        const levels = Array.from({ length: at + 14 }, (_, frame) => stdout[frame * 64 * 64 + 32 * 64 + 32]!);
        const shown = levels.map(level => level < 20 ? "-" : Math.round((level - 40) / 16)), meant = levels.map((_, frame) => frame < at || frame >= at + 12 ? "-" : frame - at);
        if (shown.join() !== meant.join()) wrong.push(`at ${rate}, laid at frame ${at}: ${shown.slice(at - 1).join(" ")}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([["mp4", 24], ["mp4", 30], ["avi", 24], ["avi", 30]] as const)("plays the pictures of a take that starts or ends between two frames as from a finer clock, from an .%s file at %s whose clock counts frames", async (ending, rate) => {
    // The shades again, 7 apart. Every time was cut to whole frames: a take played a picture ahead from its first frame,
    // and the last frame of its cut was empty.
    const source = ["-f", "lavfi", "-i", `color=c=black:s=64x64:r=${rate}:d=1,geq=lum='16+7*N':cb=128:cr=128`], h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p"];
    const timed: Project = createProject("Timed", { width: 64, height: 64, fps: rate, aspect: "custom" });
    for (const [id, file, encode] of [["fine", `between-${rate}-fine.mp4`, h264], ["coarse", `between-${rate}.${ending}`, ending === "avi" ? ["-c:v", "mpeg4", "-q:v", "2"] : [...h264, "-video_track_timescale", String(rate)]]] as const) {
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...source, ...encode, path.join(dir, file)]);
      const probe = await probeMedia(path.join(dir, file));
      timed.media.push({ id, kind: "video", name: id, path: file, ...probeToAssetFields(probe), previewClock: probe.previewClock });
    }
    /** Which picture each frame of a section shows, by its shade, and 0 where there is none. */
    const played = async (clips: MediaClip[], from: number, to: number) => {
      const graph = await buildFilterGraph(timed, { ...edit(clips), projectId: timed.id }, { start: from / rate, end: to / rate }, { mediaRoot: dir, pictureOnly: true });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
      return Array.from({ length: to - from }, (_, i) => Math.round(stdout[i * 64 * 64 + 32 * 64 + 32]! * 219 / 255 / 7)).join(" ");
    };
    const wrong: string[] = [], compare = async (what: string, clips: (id: string) => MediaClip[], from: number, to: number, due?: (frame: number) => number) => {
      const [fine, coarse] = await Promise.all(["fine", "coarse"].map(id => played(clips(id), from, to)));
      if (due) expect([what, fine]).toEqual([what, Array.from({ length: to - from }, (_, i) => due(from + i)).join(" ")]);
      if (coarse !== fine) wrong.push(`${what}: ${coarse}, for ${fine}`);
    };
    // Pictures 5 to 16 from between frames 4 and 5, in a section from the start and one from frame 3.
    for (const at of [4.4, 4.6, 4.9]) for (const from of [0, 3]) for (const look of [{}, { transform: Transform.parse({ scale: 1.1 }) }, { opacity: 0.5 }])
      await compare(`from ${at}, ${JSON.stringify(look)}, in a section from ${from}`, id => [makeMediaClip(id, 5 / rate, 17 / rate, at / rate, { id: "take", ...look })], from, 20, at < 4.5 || "opacity" in look ? undefined : f => f < 5 || f > 16 ? 0 : f);
    // Split a little past a picture, it plays straight on. Half a picture at 24 is a hair less than half once it is written to six places.
    for (const past of [0.1, 0.3, 0.5, 0.7]) {
      const at = (12 + past) / rate;
      await compare(`split ${past} past`, id => [makeMediaClip(id, 0, at, 0, { id: "first" }), makeMediaClip(id, at, 0.8, at, { id: "second" })], 0, 19, f => f);
    }
    expect(wrong).toEqual([]);
  });

  describe.each([["mp4", 24], ["mp4", 30], ["avi", 24], ["avi", 30]] as const)("in an .%s file at %s", (ending, rate) => {
    const keyframes = [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 0.3, transform: { scale: 1.2 }, ease: "linear" as const }];
    /** A second of the shades again, 7 apart, by a filter and with a sound that may run on past them. */
    const record = async (name: string, filter = "", sound = 0, fps = 60) => {
      const file = `${name}-${rate}.${ending}`;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=64x64:r=${rate}:d=1,geq=lum='16+7*N':cb=128:cr=128${filter}`,
        ...sound ? ["-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono:d=${sound}`, "-c:a", "alac"] : [], ...filter ? ["-fps_mode", "passthrough"] : [],
        ...ending === "avi" ? ["-c:v", "mpeg4", "-q:v", "2"] : ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", "-video_track_timescale", String(rate)], path.join(dir, file)]);
      const timed: Project = createProject("Timed", { width: 64, height: 64, fps, aspect: "custom" }), probe = await probeMedia(path.join(dir, file));
      timed.media = [{ id: name, kind: "video", name, path: file, ...probeToAssetFields(probe), previewClock: probe.previewClock }];
      /** Which picture each frame of a take shows, by its shade, from a frame on. Its cuts are given in pictures, and saved to a millionth of a second. */
      return async (from: number, to: number, look: Partial<MediaClip>, at = 0) => {
        const take = makeMediaClip(name, Number((from / rate).toFixed(6)), Number((to / rate).toFixed(6)), at / fps, { id: "take", ...look }), frames = Math.ceil(clipEnd(take) * fps - 0.06);
        const graph = await buildFilterGraph(timed, { ...edit([take]), projectId: timed.id }, { start: 0, end: (frames + 2) / fps }, { mediaRoot: dir, pictureOnly: true });
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
        return Array.from({ length: frames }, (_, i) => Math.round(stdout[i * 64 * 64 + 32 * 64 + 32]! * 219 / 255 / 7)).slice(Math.ceil(at));
      };
    };

    it("shows no picture from past the cuts of a take that zooms, has a mask or plays backwards", async () => {
      // A read goes to a whole tick of the file's clock, here a whole picture, and the end of the take was counted from
      // there: the picture after it came through, the last of the take and the first of one played backwards.
      const looks = { zoomed: { keyframes }, masked: { mask: ClipMask.parse({ shape: "circle", radius: 0.9, feather: 0 }) }, backwards: { reverse: true }, "backwards and zoomed": { reverse: true, keyframes }, "slowed and zoomed": { speed: 0.5, keyframes } };
      const wrong: string[] = [], played = await record("past");
      // Where the cuts fall between two pictures. The read goes to the later one, or to the one before. The last take but one
      // is shorter than two pictures, and one is up all through the last, which has a frame of its own only when it plays forwards.
      for (const [from, to] of [[5.55, 11.85], [5.7, 11.85], [5.9, 12.1], [5.5, 11.9], [6.5, 12.9], [5.3, 11.9], [5.2, 12.1], [9.55, 10.97], [9.6, 9.8]] as const) for (const [name, look] of Object.entries(looks)) {
        const back = "reverse" in look, speed = "speed" in look ? look.speed : 1;
        if (back && to - from < 1) continue;
        const shown = await played(from, to, look);
        const due = shown.map((_, i) => back ? Math.ceil(to - i * rate / 60) - 1 : Math.floor(from + i * speed * rate / 60));
        // A take starts with the picture nearest to its cut, and so can be one ahead of its recording. Played backwards, it starts with its last.
        const opens = name === "slowed and zoomed" ? shown[0]! : Math.min(back ? Infinity : Math.ceil(from - 0.5), Math.ceil(to) - 1);
        if (shown[0] !== opens || shown.some((n, i) => n < Math.floor(from) || n >= to || Math.abs(n - due[i]!) > 1)) wrong.push(`${name}, ${from} to ${to}: ${shown.join(" ")}, for ${due.join(" ")}`);
      }
      expect(wrong).toEqual([]);
    });

    it("ends a take with its own last picture where it was cut on the next one, in whole milliseconds", async () => {
      // Those can be a hair after that picture, which came through: the first of a take played backwards, or the last of one
      // that starts between two frames, as it can be a picture ahead. Without it, that take holds the one before.
      const played = await record("hair", "", 0, rate), wrong: string[] = [];
      for (const [look, at] of [[{}, 4.3], [{ transform: Transform.parse({ scale: 1.1 }) }, 4.3], [{ keyframes }, 4.3], [{ mask: ClipMask.parse({ shape: "circle", radius: 0.9, feather: 0 }) }, 4.3], [{ reverse: true }, 4], [{ reverse: true, speed: 0.5 }, 4]] as [Partial<MediaClip>, number][]) {
        const shown = await played(5, 12.01, look, at), speed = look.speed ?? 1, due = shown.map((_, i) => look.reverse ? 11 - Math.floor(i * speed) : Math.min(11, 6 + i));
        if (shown.join() !== due.join()) wrong.push(`${JSON.stringify(look)}: ${shown.join(" ")}, for ${due.join(" ")}`);
      }
      // A length is rounded to a 512th of a tick, so a picture a little further from the cut can be left out too.
      const shown = await played(5, 12 + rate / 2000 + 0.0006, {}, 4.3);
      if (shown.join() !== "6,7,8,9,10,11,11") wrong.push(`cut half a millisecond after a picture: ${shown.join(" ")}`);
      expect(wrong).toEqual([]);
    });

    // An .avi is as long as its picture, so no take of it can.
    it.runIf(ending === "mp4")("holds the last picture to the end of a take that begins after it, where the sound runs on", async () => {
      const played = await record("ends", "", 1.2, rate), wrong: string[] = [];
      for (const [from, to] of [[rate, rate + 1.1], [rate, rate + 2.05], [rate + 0.4, rate + 3.45]] as const) for (const look of [{}, { keyframes }, { reverse: true }]) {
        const shown = await played(from, to, look);
        if (shown.some(n => n !== rate - 1)) wrong.push(`${from} to ${to}, ${JSON.stringify(look)}: ${shown.join(" ")}`);
      }
      expect(wrong).toEqual([]);
    });

    it("shows each picture of a take for as long as its recording does, where that left some out", async () => {
      // From the fifth picture to the twentieth there is none.
      const played = await record("gap", ",select='lt(n,5)+gte(n,20)'"), wrong: string[] = [];
      for (const [from, to] of [[15.7, 22.4], [2.6, 21.2], [15.3, 22.6], [15.55, 22.45]] as const) {
        const shown = await played(from, to, { keyframes }), due = shown.map((_, i) => { const up = Math.floor(from + i * rate / 60 + 1e-4); return up >= 5 && up < 20 ? 4 : up; });
        // Each comes on the frame nearest to its time, which can be the one before. The last is there too.
        if (shown.some((n, i) => n !== due[i] && n !== (due[i + 1] ?? due[i])) || shown.at(-1) !== due.at(-1)) wrong.push(`${from} to ${to}: ${shown.join(" ")}, for ${due.join(" ")}`);
      }
      expect(wrong).toEqual([]);
    });
  });

  it("plays each frame of an animated take in its place, in a section that starts partway through it or before it", async () => {
    // The shades in an ordinary file. A take that zooms is put on the project's frames before it is moved onto its
    // section's clock, and from two section starts in three it skipped a frame and left the section's last one empty.
    await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black:s=64x64:r=30:d=2,geq=lum='16+4*N':cb=128:cr=128", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", path.join(dir, "shades.mp4")]);
    const plain: Project = createProject("Zoomed", { width: 64, height: 64, fps: 30, aspect: "custom" });
    plain.media = [{ id: "shades", kind: "video", name: "shades", path: "shades.mp4", duration: 2, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
    const keyframes = [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 1.6, transform: { scale: 1.2 }, ease: "linear" as const }];
    const wrong: string[] = [];
    // The take starts with the video, or four frames into it.
    for (const lead of [0, 4]) {
      const timeline = { ...edit([makeMediaClip("shades", 0, 48 / 30, lead / 30, { id: "take", keyframes })]), projectId: plain.id };
      for (const from of [0, 1, 2, 3, 4, 5, 10]) {
        const graph = await buildFilterGraph(plain, timeline, { start: from / 30, end: (from + 8) / 30 }, { mediaRoot: dir, pictureOnly: true });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
          const shown = Array.from({ length: stdout.length / (64 * 64) }, (_, frame) => stdout[frame * 64 * 64 + 32 * 64 + 32]!);
          const meant = Array.from({ length: 8 }, (_, frame) => from + frame < lead ? 0 : Math.round(4 * (from + frame - lead) * 255 / 219));
          if (shown.length !== 8 || shown.some((level, frame) => Math.abs(level - meant[frame]!) > 2)) wrong.push(`take at frame ${lead}, section from frame ${from}: ${shown.join(" ")}, for ${meant.join(" ")}`);
        } finally { await graph.cleanup(); }
      }
    }
    expect(wrong).toEqual([]);
  });
});
