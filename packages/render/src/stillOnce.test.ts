import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, makeMediaClip } from "@scarlet/timeline";
import type { MediaClip, Project, Timeline } from "@scarlet/timeline";
import { fnum, resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";

let dir: string;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const repeatAt = (fps: number) => `loop=loop=-1:size=1:start=0,settb=AVTB,setpts=N/${fnum(fps)}/TB,fps=${fnum(fps)}`;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-still-once-"));
  const ff = (args: string[]) => runCapture(resolveFfmpeg(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  await ff(["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1", "-q:v", "2", path.join(dir, "photo.jpg")]);
  await ff(["-f", "lavfi", "-i", "color=c=red@0.0:s=320x160,format=rgba,drawbox=x=40:y=40:w=240:h=80:color=yellow@0.8:t=fill",
    "-frames:v", "1", path.join(dir, "logo.png")]);
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function edit(fps: number, clips: MediaClip[]): { project: Project; timeline: Timeline } {
  const project = createProject("Stills", { width: 320, height: 180, fps, aspect: "custom" });
  project.media = [
    { id: "photo", kind: "image", name: "photo", path: "photo.jpg", width: 640, height: 480, hasAlpha: false },
    { id: "logo", kind: "graphic", name: "logo", path: "logo.png", width: 320, height: 160, hasAlpha: true },
  ];
  const timeline: Timeline = { version: "draft", parent: null, projectId: project.id, name: "Main", background: "#202020", markers: [],
    tracks: clips.map((clip, i) => ({ id: `v${i}`, kind: "video", name: `V${i}`, muted: false, hidden: false, clips: [clip] })) };
  return { project, timeline };
}

/**
 * The frames of `range` as the renderer draws them now, and as it drew them before stills were read once: the image
 * reader's own loop (`-loop 1 -framerate`) handing the graph a fresh decode every frame, every step run on each.
 */
async function nowAndBefore(fps: number, clips: MediaClip[], range: { start: number; end: number }, singleFrame = false) {
  const { project, timeline } = edit(fps, clips);
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, singleFrame });
  const repeat = repeatAt(fps);
  try {
    // With several threads even two runs of one shadow can differ by a level.
    const frames = async () => (await runCapture(resolveFfmpeg(), ["-v", "error", "-filter_complex_threads", "1", ...graph.args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"])).stdout;
    const now = await frames();
    const script = graph.args[graph.args.findIndex(arg => /filter_complex/.test(arg)) + 1]!;
    expect(graph.args).not.toContain("-loop");
    // Undo the change: the loop out of the graph, the clip's time first again, and the loop back on the reader.
    const before = graph.graph.split("\n").map(line => line
      .replace(new RegExp(`^(\\[\\d+:v\\])(.*?),${escape(repeat)},(trim=duration=[^,]+),(setpts=[^,;[]+)`), "$1$3,$4,$2")
      .replace(`${repeat},`, "")).join("\n");
    await fs.writeFile(script, before);
    const args = [...graph.args];
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== "-i" || !/\.(jpg|png)$/.test(args[i + 1]!)) continue;
      const t = args.lastIndexOf("-t", i);
      args.splice(t, 0, "-loop", "1", "-framerate", fnum(fps));
      i += 4;
    }
    const old = (await runCapture(resolveFfmpeg(), ["-v", "error", "-filter_complex_threads", "1", ...args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"])).stdout;
    return { graph: graph.graph, now, before: old, frames: now.length / (320 * 180 * 4) };
  } finally { await graph.cleanup(); }
}

it("reads a photo once and fits it once, drawing the same frames as a read and a fit on every frame", async () => {
  const fades = makeMediaClip("photo", 0, 1.5, 0.4321, { id: "fades", videoFadeIn: 0.3, videoFadeOut: 0.4 });
  const result = await nowAndBefore(30000 / 1001, [fades], { start: 0, end: 2.1 });
  // The fit comes before the loop: the photo is scaled once.
  expect(result.graph).toMatch(/\[0:v\]scale=[^;]*,setsar=1,scale=.*loop=loop=-1/);
  expect(result.frames).toBe(Math.round(2.1 * 30000 / 1001));
  expect(result.now.equals(result.before)).toBe(true);
});

it("fits once a still with corners, a border, a turn, a crop and a flip, and a section starting inside it", async () => {
  const shaped = makeMediaClip("photo", 0, 2, 0.37, { id: "shaped", videoFadeOut: 0.5,
    transform: { scale: 0.6, x: 0.1, y: -0.05, rotation: 12, cornerRadius: 0.08, borderWidth: 6, borderColor: "#ff00ff", cropLeft: 0.1, flipX: true } });
  for (const range of [{ start: 0, end: 2.5 }, { start: 1.13, end: 2.4 }]) {
    const result = await nowAndBefore(30, [shaped], range);
    expect(result.graph).toMatch(/rotate=.*loop=loop=-1/);
    expect(result.now.equals(result.before)).toBe(true);
  }
});

it("fits once a see-through graphic over a photo, and draws one frame of each as before", async () => {
  const photo = makeMediaClip("photo", 0, 2, 0, { id: "under", opacity: 0.7 });
  const logo = makeMediaClip("logo", 0, 1.2, 0.5, { id: "over", transform: { scale: 0.5, y: 0.3 }, videoFadeIn: 0.3, videoFadeOut: 0.3 });
  const result = await nowAndBefore(30, [photo, logo], { start: 0, end: 2 });
  expect(result.now.equals(result.before)).toBe(true);
  const one = await nowAndBefore(30, [photo, logo], { start: 0.6, end: 0.6 + 1 / 30 }, true);
  expect(one.frames).toBe(1);
  expect(one.now.equals(one.before)).toBe(true);
});

it("filters a stationary photo once and keeps its fades on the clip clock", async () => {
  const photo = makeMediaClip("photo", 0, 2.1, 0.17, {
    videoFadeIn: 0.4, videoFadeOut: 0.6, effects: [
      { type: "blur", enabled: true, params: { sigma: 7 } },
      { type: "color", enabled: true, params: { saturation: 0.6 } },
      { type: "grain", enabled: false, params: {} },
    ],
  });
  const result = await nowAndBefore(30000 / 1001, [photo], { start: 0.31, end: 2.4 });
  expect(result.graph).toMatch(/gblur=.*eq=.*scale=.*loop=loop=-1.*fade=t=in.*fade=t=out/);
  expect(result.now.equals(result.before)).toBe(true);
});

it.each([
  { scale: 0.6, shadow: true },
  { scale: 0.55, x: 0.1, shadow: { blur: 30, opacity: 0.7 }, borderWidth: 10, borderColor: "#F2EFEA", cornerRadius: 0.05 },
  { scale: 0.7, shadow: { color: "#334455", offsetX: -8 }, cornerRadius: 0.1, cropLeft: 0.1 },
])("draws an opaque photo's shadow once, as it was drawn on every frame: %o", async transform => {
  const photo = makeMediaClip("photo", 0, 1.5, 0.37, { id: "shadow", videoFadeIn: 0.3, videoFadeOut: 0.4, transform });
  for (const range of [{ start: 0, end: 2 }, { start: 0.8, end: 1.9 }]) {
    const result = await nowAndBefore(30000 / 1001, [photo], range);
    expect(result.graph).toMatch(/gblur=.*loop=loop=-1/s);
    expect(result.now.equals(result.before)).toBe(true);
  }
});

it("poses a keyframed still once in a section where it holds still, and on every frame where it moves", async () => {
  for (const [id, transform] of [["photo", { shadow: true, cornerRadius: 0.1 }], ["logo", { rotation: 5 }]] as const) {
    const { project, timeline } = edit(30, [makeMediaClip(id, 0, 3, 0.37, { transform, videoFadeOut: 1.5, keyframes: [
      { time: 0, transform: { x: 0.3, scale: 0.5 }, ease: [0.3, 0, 0.2, 1] }, { time: 0.6, transform: { x: 0.1, scale: 0.7 }, ease: "linear" },
    ] })]);
    const build = (start: number) => buildFilterGraph(project, timeline, { start, end: start + 0.6 }, { mediaRoot: dir, pictureOnly: true });
    const moving = await build(0.5), held = await build(1.8);
    try {
      expect(moving.graph).toMatch(/loop=loop=-1.*perspective=/s);
      expect(held.graph).toMatch(/perspective=.*loop=loop=-1/s);
      const frames = async () => (await runCapture(resolveFfmpeg(), ["-v", "error", "-filter_complex_threads", "1", ...held.args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"])).stdout;
      const once = await frames();
      const each = held.graph.replace(/(perspective=.*?,format=yuva420p),(loop=loop=-1:size=1:start=0,settb=AVTB,setpts=[^,]+,fps=[^,]+,trim=[^,]+,setpts=[^,]+)/, "$2,$1");
      expect(each).toMatch(/loop=loop=-1.*perspective=/s);
      await fs.writeFile(held.scriptPath, each);
      expect(once.length).toBeGreaterThan(0);
      expect(once.equals(await frames())).toBe(true);
    } finally { await moving.cleanup(); await held.cleanup(); }
  }
});

it("keeps a still's changing effects and a see-through picture's drop shadow on every frame, reading the file once", async () => {
  const grain = makeMediaClip("photo", 0, 1, 0, { id: "grain", effects: [{ id: "e", type: "grain", params: { amount: 0.3 } }] });
  const result = await nowAndBefore(30, [grain], { start: 0, end: 1 });
  // Grain moves every frame, so the picture is repeated before it. Only the way into the video's colours comes first.
  expect(result.graph).toMatch(/\[0:v\]scale=[^;]*?,loop=loop=-1.*noise=/);
  expect(result.now.equals(result.before)).toBe(true);
  // On a layer with see-through edges FFmpeg's shadow isn't the same twice, so it is drawn on each frame as it was.
  for (const [id, rotation] of [["logo", 0], ["photo", 8]] as const) {
    const { project, timeline } = edit(30, [makeMediaClip(id, 0, 1, 0, { id: "shadow", transform: { scale: 0.6, rotation, shadow: true } })]);
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true });
    try { expect(graph.graph).toMatch(/\[0:v\]scale=[^;]*?,loop=loop=-1.*gblur/); } finally { await graph.cleanup(); }
  }
});

it("decodes a moving transparent graphic once inside a recorded static hold, matching full-frame decode pixel for pixel", async () => {
  const ff = (args: string[]) => runCapture(resolveFfmpeg(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  const mov = path.join(dir, "held-overlay.mov");
  // First 0.3s moves (frames 0..8), 0.3s..1.8s is a static transparent card (frames 9..53).
  await ff([
    "-f", "lavfi", "-i", "color=c=black@0.0:s=320x180:r=30:d=1.8,format=rgba,drawbox=x='if(lt(t,0.3),round(t*100),40)':y=30:w=120:h=80:color=yellow@0.8:t=fill," +
      // Its colours are named in the picture itself, as a graphic's are. FFmpeg 7.1 to 8.0 reads no name from one that has it only in the file.
      "scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-alpha_bits", "16", mov,
  ]);
  const make = (holds?: Array<{ start: number; end: number }>) => {
    const project = createProject("Held graphic", { width: 320, height: 180, fps: 30, aspect: "custom" });
    project.media = [
      { id: "photo", kind: "image", name: "photo", path: "photo.jpg", width: 640, height: 480, hasAlpha: false },
      { id: "card", kind: "graphic", name: "card", path: "held-overlay.mov", width: 320, height: 180, duration: 1.8, fps: 30, hasAlpha: true,
        graphic: { source: "graphics/gfx_1/index.html", ...(holds && { holds }) } },
    ];
    const timeline: Timeline = {
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#202020", markers: [],
      tracks: [
        { id: "v0", kind: "video", name: "V0", muted: false, hidden: false, clips: [makeMediaClip("photo", 0, 1.8, 0)] },
        { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [
          makeMediaClip("card", 0, 1.8, 0, { transform: { scale: 0.75, x: 0.1 }, videoFadeOut: 0.2 }),
        ] },
      ],
    };
    return { project, timeline };
  };
  // Inside the hold [0.3, 1.8]: section [0.6, 1.5] decodes one frame and fits once before looping.
  const fast = make([{ start: 0.3, end: 1.8 }]);
  const full = make(undefined);
  const gFast = await buildFilterGraph(fast.project, fast.timeline, { start: 0.6, end: 1.5 }, { mediaRoot: dir, pictureOnly: true });
  const gFull = await buildFilterGraph(full.project, full.timeline, { start: 0.6, end: 1.5 }, { mediaRoot: dir, pictureOnly: true });
  try {
    expect(gFast.graph).toMatch(/\[1:v\]trim=end_frame=1,scale=.*loop=loop=-1/);
    expect(gFull.graph).not.toMatch(/\[1:v\]trim=end_frame=1/);
    const rawFast = (await ff([...gFast.args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"])).stdout;
    const rawFull = (await ff([...gFull.args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"])).stdout;
    expect(rawFast.length).toBe(27 * 320 * 180 * 4);
    expect(rawFast.equals(rawFull)).toBe(true);
  } finally { await gFast.cleanup(); await gFull.cleanup(); }

  // Across the motion boundary [0.1, 0.8]: decodes every frame normally.
  const gEdge = await buildFilterGraph(fast.project, fast.timeline, { start: 0.1, end: 0.8 }, { mediaRoot: dir, pictureOnly: true });
  try { expect(gEdge.graph).not.toMatch(/\[1:v\]trim=end_frame=1/); } finally { await gEdge.cleanup(); }
});
