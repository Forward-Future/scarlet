import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, makeMediaClip, type MediaClip, type Project, type Timeline, type Transition } from "@scarlet/timeline";
import { buildFilterGraph, ffColor, renderFullCached, renderPlaybackSegment, runCapture, segmentKey, type GraphOptions } from "./index.js";
import { planTransitions } from "./transitions.js";
import { resolveFfmpeg } from "./exec.js";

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
    // edge, which a blurred transition's finer colour sampling draws a shade apart (16 of 255; the wrong size is 255).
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
    for (const [kind, most] of Object.entries(resized)) expect(most, `${kind}: ${JSON.stringify(resized)}`).toBeLessThanOrEqual(24);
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
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
          return Array.from({ length: stdout.length / (64 * 64) }, (_, frame) => stdout[frame * 64 * 64 + 32 * 64 + 32]!);
        } finally { await graph.cleanup(); }
      };
      const whole = await shade(12, 36);
      // Sections that start two frames into the way down and two frames into the way up.
      const parts = [...await shade(12, 21), ...await shade(21, 26), ...await shade(26, 36)];
      expect(parts.length, name).toBe(whole.length);
      // The dip is there: black at the join, and the footage as it is either side of it.
      expect([whole[0]! > 40, whole[12]! < 20, whole[23]! > 140], `${name}: ${whole.join(" ")}`).toEqual([true, true, true]);
      // Frame 32 is clear of the dip, in a section that starts inside it: it is the footage's own frame 32.
      expect(Math.abs(parts[20]! - Math.round(4 * 32 * 255 / 219)), `${name}: ${parts[20]}`).toBeLessThanOrEqual(1);
      whole.forEach((level, i) => { if (Math.abs(level - parts[i]!) > 1) apart.push(`${name} frame ${12 + i}: ${parts[i]} for ${level}`); });
    }
    expect(apart).toEqual([]);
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
});

describe("takes on a clock that counts frames", () => {
  it("plays each take from its own first frame to its last after a straight cut, on footage whose clock counts frames", async () => {
    // The shades again. A take placed a hair under a whole frame of its file's clock played a frame early, a shade
    // lighter all through, and left its last frame empty.
    const wrong: string[] = [];
    for (const [name, r, rate] of [["30", "30", 30], ["29.97", "30000/1001", 30000 / 1001], ["23.976", "24000/1001", 24000 / 1001]] as const) {
      const file = `shades-${name}.avi`;
      await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=black:s=64x64:r=${r}:d=2,geq=lum='16+4*N':cb=128:cr=128`, "-c:v", "mpeg4", "-q:v", "2", path.join(dir, file)]);
      const timed: Project = createProject("Timed", { width: 64, height: 64, fps: rate, aspect: "custom" });
      timed.media = [{ id: "shades", kind: "video", name: "shades", path: file, duration: 2, fps: rate, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
      for (const cut of [4, 5, 6, 7, 12]) {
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
          if (shown.length !== meant.length || shown.some((level, frame) => Math.abs(level - meant[frame]!) > 2)) wrong.push(`${name} cut at frame ${cut}: ${shown.join(" ")}, for ${meant.join(" ")}`);
        } finally { await graph.cleanup(); }
      }
    }
    expect(wrong).toEqual([]);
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
