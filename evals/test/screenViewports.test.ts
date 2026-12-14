import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProject,
  emptyTimeline,
  makeMediaClip,
  makeTrack,
  MediaAsset,
  Transform,
  ClipMask,
  mediaSourceAt,
  type MediaClip,
} from "../../packages/timeline/src/index.ts";
import { extractFrame, renderTimelineFrameFFmpeg } from "../../packages/render/dist/frame.js";
import { composeViewports, type Viewport, type Rect } from "../src/screenViewports.ts";
import { verifyViewports } from "../src/placeViewports.ts";

function fixture() {
  const p = createProject("Synthetic crop", { width: 640, height: 360, fps: 30 }),
    t = emptyTimeline(p.id);
  p.head = t.version;
  for (const id of ["screen", "camera"])
    p.media.push(
      MediaAsset.parse({
        id,
        name: id + ".mp4",
        kind: "video",
        path: id + ".mp4",
        width: 640,
        height: 360,
        fps: 30,
        duration: 8,
        hasAudio: false,
        status: "ready",
      }),
    );
  const first = makeMediaClip("screen", 0, 2, 0, { id: "a" }),
    second = makeMediaClip("screen", 3, 7, 2, { id: "b", speed: 2 });
  t.tracks[0]!.clips = [first, second];
  const camera = makeTrack("video", "Presenter", "cam"),
    face = makeMediaClip("camera", 0, 4, 0, {
      id: "face",
      transform: Transform.parse({ x: 1 / 3, scale: 1, cropLeft: 1 / 3, cropRight: 1 / 3 }),
    });
  camera.clips.push(face);
  t.tracks.push(camera);
  const q: Viewport = {
    file: "capture.png",
    why: "Selected demonstration",
    start: 1,
    end: 5,
    layout: "portrait",
    area: [35, 5, 65, 95],
  };
  function replay(...changes: Partial<Viewport>[]) {
    const viewports = changes.length ? changes.map((data) => ({ ...q, ...data })) : [q];
    return composeViewports(p, t, [{ screen: "screen", viewports }]);
  }
  return { p, t, q, first, second, face, replay };
}
it("intersects both retained fragments with the screen clock and preserves all other layers and sound", () => {
  const { p, t, replay } = fixture(),
    old = structuredClone(t),
    { project, timeline, audit } = replay();
  expect(t).toEqual(old);
  expect(project.media).toEqual(p.media);
  expect(audit.placements.map((x) => [x.sourceIn, x.sourceOut, x.start, x.end])).toEqual([
    [1, 2, 1, 2],
    [3, 5, 2, 3],
  ]);
  expect(timeline.tracks.filter((x) => !audit.addedTracks.includes(x.id))).toEqual(old.tracks);
  expect(timeline.tracks.map((x) => x.name)).toEqual([
    "V1",
    "Viewport | Background",
    "Viewport | Soft copy",
    "Viewport | Moving picture",
    "A1",
    "Presenter",
  ]);
  for (const layer of timeline.tracks.slice(1, 4)) {
    expect(layer.kind).toBe("video");
    expect(layer.muted).toBe(true);
    for (const c of layer.clips) if (c.kind === "media") expect(c.volume).toBe(0);
  }
  expect(audit.beforeSeconds).toBe(audit.afterSeconds);
});
it("preserves the moving source clock through ramps and reversals", () => {
  const { first, replay } = fixture();
  first.reverse = true;
  first.speedKeyframes = [
    { time: 0, speed: 1, ease: "linear" },
    { time: 1.5, speed: 2, ease: "linear" },
  ];
  const { timeline, audit } = replay();
  const c = timeline.tracks[3]!.clips[0] as MediaClip;
  expect(c.reverse).toBe(true);
  expect(c.sourceIn).toBe(1);
  expect(c.sourceOut).toBe(2);
  for (const t of [0, audit.placements[0]!.end / 2, audit.placements[0]!.end])
    expect(mediaSourceAt(c, t)).toBeCloseTo(mediaSourceAt(first, t), 7);
});
it("keeps the full crop centered without distortion and stays inside the verified rectangle", () => {
  const { replay } = fixture(),
    area: Rect = [25, 20, 75, 80];
  const fit = replay({ layout: "fit", area }).audit.placements[0]!,
    panel = replay({ layout: "panel", area }).audit.placements[0]!;
  expect(fit.sourceRect).toEqual([160, 72, 480, 288]);
  expect(fit.box[0]).toBeCloseTo((640 - (320 * 360) / 216) / 2);
  expect(fit.box[3]).toBeCloseTo(360);
  expect(panel.box[0]).toBeCloseTo(0);
  expect(panel.box[2]).toBeCloseTo((640 * 2) / 3);
  const tight = replay({ area: [35.01, 5.01, 64.99, 94.99] }).audit.placements[0]!;
  expect(tight.sourceRect).toEqual([226, 20, 414, 340]);
  expect(tight.blurRect![0]).toBeGreaterThan(tight.sourceRect[0]);
  expect(tight.blurRect![2]).toBeLessThan(tight.sourceRect[2]);
});
it("does not add pictures over hidden footage, full-screen cover, cuts or partial masks", () => {
  for (const mode of ["disabled", "transparent", "hidden", "covered", "mask", "still", "trim"]) {
    const { t, first, second, face, replay } = fixture();
    if (mode === "hidden") t.tracks[0]!.hidden = true;
    if (mode === "covered") face.transform = Transform.parse({});
    for (const c of [first, second]) {
      if (mode === "disabled") c.enabled = false;
      if (mode === "transparent") c.opacity = 0;
      if (mode === "mask") c.mask = ClipMask.parse({ shape: "rect", width: 0.5, height: 0.5 });
      if (mode === "still") c.freezeFrame = true;
    }
    const { timeline, audit } = mode === "trim" ? replay({ start: 2.1, end: 2.9 }) : replay();
    expect(timeline).toEqual(t);
    expect(audit.placements).toHaveLength(0);
    expect(audit.dropped.length).toBeGreaterThan(0);
  }
});
it("splits around an opaque camera return and respects its right panel", () => {
  const { face, replay, first } = fixture();
  face.timelineIn = 1.25;
  face.sourceOut = 0.25;
  face.transform = Transform.parse({});
  first.mask = ClipMask.parse({ shape: "rect", x: 1 / 3, y: 0.5, width: 2 / 3, height: 1 });
  const { audit } = replay({ end: 1.75 });
  expect(audit.placements.map((x) => [x.start, x.end])).toEqual([
    [1, 1.25],
    [1.5, 1.75],
  ]);
});
it("rejects invalid rectangles and overlapping choices without guessing", () => {
  const { replay } = fixture();
  for (const area of [
    [-1, 0, 80, 90],
    [0, 0, 100.1, 100],
    [30, 20, 20, 80],
    [0, 0, 0.01, 90],
  ] as Rect[])
    expect(() => replay({ area })).toThrow();
  expect(() => replay({}, { start: 1.25, end: 1.5 })).toThrow(/Conflicting/);
  expect(() => replay({ start: 4, end: 4 })).toThrow(/window/);
});
it("replays an inspected moving crop, keeps the presenter sharp and rejects an altered capture", async () => {
  const d = mkdtempSync(join(tmpdir(), "moving-crop-")),
    ffmpeg = process.env.SCARLET_FFMPEG ?? "ffmpeg";
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const save = (name: string, v: unknown) => writeFileSync(join(d, name), JSON.stringify(v));
  try {
    const { p, t, q } = fixture();
    const encode = (args: string[], name: string) =>
      execFileSync(ffmpeg, [
        "-v",
        "error",
        "-nostdin",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-filter_complex_threads",
        "1",
        "-f",
        "lavfi",
        "-i",
        ...args,
        "-an",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-preset",
        "ultrafast",
        "-crf",
        "8",
        join(d, name),
      ]);
    encode(
      [
        "color=magenta:s=640x360:r=30:d=2",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=192x324:r=30:d=2",
        "-filter_complex",
        "[0:v][1:v]overlay=224:18",
      ],
      "screen.mp4",
    );
    encode(["color=green:s=640x360:r=30:d=2"], "camera.mp4");
    const screen = p.media[0]!;
    screen.hash = hash(readFileSync(join(d, screen.path)));
    screen.duration = 2;
    const image = await extractFrame(join(d, screen.path), 1.25, {
      native: true,
      format: "png",
      area: [0.35, 0.05, 0.65, 0.95],
      fps: 30,
      indexedMp4: true,
    });
    writeFileSync(join(d, q.file), image);
    const common = { project: "test", head: "base", skill: "skill-hash" };
    save("input.json", {
      ...common,
      readings: { screen: screen.id, ranges: [{ start: 0, end: 2 }], viewports: true },
      media: [{ id: screen.id, hash: screen.hash, duration: 2 }],
    });
    const evidence = {
      ...common,
      screen: screen.id,
      task: "task",
      unchanged: true,
      files: { [q.file]: hash(image) },
      viewports: [{ ...q, sample: 1.25, end: 1.9 }],
    };
    save("evidence.json", evidence);
    const { pass, proof } = await verifyViewports(p, d, d);
    expect(proof.checks).toHaveLength(1);
    const { project, timeline } = composeViewports(p, t, [pass]);
    const photos = [];
    for (const start of [1.25, 1.75]) {
      const frame = await renderTimelineFrameFFmpeg(project, timeline, { start, end: start + 1 / 30 }, d, undefined, 640);
      const rgb = execFileSync(
        ffmpeg,
        [
          "-v",
          "error",
          "-nostdin",
          "-threads",
          "1",
          "-filter_threads",
          "1",
          "-i",
          "pipe:0",
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "pipe:1",
        ],
        { input: frame },
      );
      expect(rgb.length).toBe(640 * 360 * 3);
      photos.push(rgb);
      const at = (x: number, y: number) => Array.from(rgb.subarray((y * 640 + x) * 3, (y * 640 + x + 1) * 3));
      const [r, g, b] = at(560, 185);
      expect(g!).toBeGreaterThan(100);
      expect(r! + b!).toBeLessThan(25);
      expect(at(36, 180)).not.toEqual(at(212, 180));
    }
    expect(photos[0]!.equals(photos[1]!)).toBe(false);

    // When the presenter is below the masked screen, unpainted space on the right must stay visible.
    const lower = t.tracks.pop()!;
    t.tracks.unshift(lower);
    const screenClip = t.tracks[1]!.clips[0] as MediaClip;
    screenClip.mask = ClipMask.parse({ shape: "rect", x: 1 / 3, width: 2 / 3, height: 1 });
    for (const layout of ["panel", "portrait"] as const) {
      const lowerPass = { ...pass, viewports: pass.viewports.map((v) => ({ ...v, layout })) };
      const lowerResult = composeViewports(p, t, [lowerPass]);
      expect(lowerResult.audit.placements).toHaveLength(1);
      const frame = await renderTimelineFrameFFmpeg(
        lowerResult.project,
        lowerResult.timeline,
        { start: 1.25, end: 1.25 + 1 / 30 },
        d,
        undefined,
        640,
      );
      const rgb = execFileSync(
        ffmpeg,
        [
          "-v",
          "error",
          "-nostdin",
          "-threads",
          "1",
          "-filter_threads",
          "1",
          "-i",
          "pipe:0",
          "-vf",
          "crop=2:2:560:184",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "pipe:1",
        ],
        { input: frame },
      );
      expect(rgb[1], layout).toBeGreaterThan(100);
      expect(rgb[0]! + rgb[2]!, layout).toBeLessThan(25);
    }
    save("evidence.json", { ...evidence, viewports: [{ ...evidence.viewports[0], sample: 1.95 }] });
    await expect(verifyViewports(p, d, d)).rejects.toThrow(/outside/);
    save("evidence.json", evidence);
    writeFileSync(join(d, q.file), Buffer.from("wrong"));
    await expect(verifyViewports(p, d, d)).rejects.toThrow(/hash mismatch/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}, 30_000);

it("rejects hidden and moving screen transforms without exposing a new static picture", () => {
  for (const change of ["horizontal", "vertical", "keyed", "crossing", "outside mask", "empty crop"]) {
    const { first, replay } = fixture();
    if (change === "horizontal") first.transform = Transform.parse({ x: 2 });
    if (change === "vertical") first.transform = Transform.parse({ y: -1 });
    if (change === "keyed" || change === "crossing") {
      first.keyframes = [
        { time: 0, transform: { x: 2 }, ease: "linear" },
        { time: 2, transform: { x: change === "keyed" ? 2 : 0 }, ease: "linear" },
      ];
    }
    if (change === "outside mask") {
      first.mask = ClipMask.parse({ shape: "rect", x: 1 / 3, width: 2 / 3, height: 1 });
      first.transform = Transform.parse({ x: 1 / 3, scale: 1 / 4 });
    }
    if (change === "empty crop") first.transform = Transform.parse({ cropLeft: 0.6, cropRight: 0.4 });
    expect(replay({ end: 1.8 }).audit.placements, change).toHaveLength(0);
  }
});

it("keeps static, visible cropped screen panels eligible", () => {
  const { first, replay } = fixture();
  first.transform = Transform.parse({ x: -1 / 6, scale: 2 / 3, cropLeft: 0.1, cropRight: 0.05 });
  first.mask = ClipMask.parse({ shape: "rect", x: 1 / 3, width: 2 / 3, height: 1 });
  first.keyframes = [{ time: 0.25, transform: { x: -1 / 6 }, ease: "linear" }];
  expect(replay({ end: 1.8 }).audit.placements).toHaveLength(1);
});

it("splits around a full-size opaque still but keeps a small overlay above the screen", () => {
  const { face, p, replay } = fixture();
  p.media.push(MediaAsset.parse({ ...p.media[1], id: "still", kind: "image", hasAlpha: false, path: "slide.jpg" }));
  face.mediaId = "still";
  face.transform = Transform.parse({});
  face.timelineIn = 1.25;
  face.sourceOut = 0.25;
  expect(replay({ end: 1.75 }).audit.placements.map((x) => [x.start, x.end])).toEqual([
    [1, 1.25],
    [1.5, 1.75],
  ]);
  face.transform = Transform.parse({ scale: 0.25, x: 1 / 3 });
  expect(replay({ end: 1.75 }).audit.placements.map((x) => [x.start, x.end])).toEqual([[1, 1.75]]);
});

it("keeps the source clock when a speed ramp is trimmed partway through in either direction", () => {
  for (const reverse of [false, true]) {
    const { first, second, replay } = fixture();
    second.enabled = false;
    first.sourceOut = 7;
    first.reverse = reverse;
    first.speedKeyframes = [
      { time: 0, speed: 1, ease: "linear" },
      { time: 1.5, speed: 2, ease: "linear" },
      { time: 3.5, speed: 0.75, ease: "linear" },
    ];
    const { timeline, audit } = replay({ start: 1.3, end: 3.9 });
    const [placed] = audit.placements;
    expect(placed!.start).toBeGreaterThan(first.timelineIn);
    const sources = timeline.tracks
      .filter((track) => audit.addedTracks.includes(track.id))
      .flatMap((track) => track.clips)
      .filter((clip): clip is MediaClip => clip.kind === "media");
    expect(sources).toHaveLength(2);
    for (const c of sources) {
      expect(c.speedKeyframes![0]!.time).toBeLessThan(0);
      for (let i = 0; i <= 100; i++) {
        const t = placed!.start + ((placed!.end - placed!.start) * i) / 100;
        expect(mediaSourceAt(c, t)).toBeCloseTo(mediaSourceAt(first, t), 7);
      }
    }
  }
});

it("keeps a visible held panel when the same clip switches from full to split", () => {
  const { first, replay } = fixture();
  first.mask = ClipMask.parse({ shape: "rect", x: 0.5, width: 1, height: 1 });
  first.keyframes = [
    { time: -1, transform: { x: 0 }, mask: { x: 0.5, width: 1 }, ease: "hold" },
    { time: 1.5, transform: { x: -1 / 6 }, mask: { x: 1 / 3, width: 2 / 3 }, ease: "linear" },
  ];
  const panel = replay({ end: 1.9 });
  expect(panel.audit.placements.map((p) => [p.start, p.end])).toEqual([[1, 1.9]]);
  const wide = replay({ end: 1.9, layout: "fit" });
  expect(wide.audit.placements.map((p) => [p.start, p.end])).toEqual([[1, 1.5]]);
  expect(wide.audit.dropped).toContainEqual(expect.objectContaining({ start: 1.5, end: 1.9 }));
});

it("keeps a hidden middle interval concealed and retains the original source clock", () => {
  const { first, replay } = fixture();
  first.keyframes = [
    { time: 0, transform: { x: 0 }, ease: "hold" },
    { time: 1.2, transform: { x: 2 }, ease: "hold" },
    { time: 1.6, transform: { x: 0 }, ease: "linear" },
  ];
  const out = replay({ end: 1.9 });
  expect(out.audit.placements.map((p) => [p.start, p.end, p.sourceIn, p.sourceOut])).toEqual([
    [1, 1.2, 1, 1.2], [1.6, 1.9, 1.6, 1.9],
  ]);
});
