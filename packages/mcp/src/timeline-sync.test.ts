import { describe, expect, it } from "vitest";
import { applyOps, buildMulticamTimeline, emptyTimeline, makeMediaClip, switchCameraOps, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { syncRate } from "./audio-sync.js";
import { lagBetween, syncSummary, timelineSync } from "./timeline-sync.js";

function envelope(seed: number, length: number) {
  return Array.from({ length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  });
}

const asset = (id: string, kind: "video" | "audio" = "video", hasAudio = true) =>
  ({ id, name: id, kind, hasAudio, duration: 600 }) as unknown as MediaAsset;
let n = 0;
const clip = (mediaId: string, timelineIn: number, sourceIn: number, length: number) =>
  ({ id: `c${n++}`, kind: "media", mediaId, timelineIn, sourceIn, sourceOut: sourceIn + length, speed: 1, enabled: true }) as unknown as MediaClip;
const timeline = (...tracks: MediaClip[][]) =>
  ({ tracks: tracks.map((clips, i) => ({ id: `t${i}`, kind: "video", name: `V${i + 1}`, clips })) }) as unknown as Timeline;

// The camera's sound; the screen recording started 2 s later and hears the same room.
const cameraLevels = envelope(5, 600 * syncRate);
const screenStartsAfter = 2;
const levels = async (mediaId: string, from: number, to: number) => {
  const shift = mediaId === "screen" ? screenStartsAfter : 0;
  return cameraLevels.slice(Math.round((from + shift) * syncRate), Math.round((to + shift) * syncRate)).map(v => v * (mediaId === "screen" ? 0.4 : 1));
};

/** Keep camera ranges [source from, to] in order; the screen plays the same moments over them. */
function edit(keeps: Array<[number, number]>, screenSlip: (index: number) => number = () => 0) {
  const camera: MediaClip[] = [], screen: MediaClip[] = [];
  let at = 0;
  keeps.forEach(([from, to], i) => {
    camera.push(clip("camera", at, from, to - from));
    screen.push(clip("screen", at, from - screenStartsAfter + screenSlip(i), to - from));
    at += to - from;
  });
  return timeline(camera, screen);
}

const keeps: Array<[number, number]> = [[10, 30], [40, 70], [90, 120], [150, 200], [220, 260], [300, 330]];
const assets = [asset("camera"), asset("screen")];

describe("recordings in line through the edit", () => {
  it("finds every cut in line and hears it at five spots", async () => {
    const [pair] = await timelineSync(edit(keeps), assets, 30, levels);
    expect(pair).toMatchObject({ reference: "camera", secondary: "screen", offset: screenStartsAfter, outOfLine: [], unheard: 0 });
    expect(pair!.heard).toHaveLength(5);
    expect(pair!.heard.every(h => h.late === 0)).toBe(true);
    expect(syncSummary([pair!], new Map([["camera", "Camera"], ["screen", "Screen"]]), 30))
      .toBe("Camera and Screen: placed in line throughout; heard in line at 5 spots, within a frame.");
  });

  it("doesn't call one steady offset right when no sound was compared", async () => {
    // Both laid down from their starts, 2 s out of line, and cut together ever since.
    const silent = async (mediaId: string, from: number, to: number) => mediaId === "screen" ? Array<number>(Math.round((to - from) * syncRate)).fill(0) : levels(mediaId, from, to);
    const names = new Map([["camera", "Camera"], ["screen", "Screen"]]), unsynced = edit(keeps, () => screenStartsAfter);
    const [pair] = await timelineSync(unsynced, assets, 30, silent);
    expect(pair).toMatchObject({ offset: 0, outOfLine: [], heard: [], unheard: 6 });
    expect(syncSummary([pair!], names, 30)).toBe("Camera and Screen: one offset throughout (0.00 s), which sound can't confirm: too little of it is shared in the kept parts.");
    const [mute] = await timelineSync(edit(keeps, i => (i === 3 ? 0.2 : 0)), [asset("camera"), asset("screen", "video", false)], 30, levels);
    expect(syncSummary([mute!], names, 30)).toBe("Camera and Screen: 1 stretch placed out of line, the rest at 2.00 s, which sound can't confirm: one has none.");
    // Both have sound, in stretches too short to compare.
    const [short] = await timelineSync(edit(Array.from({ length: 20 }, (_, i) => [10 + i * 20, 13.5 + i * 20])), assets, 30, levels);
    expect(syncSummary([short!], names, 30)).toBe("Camera and Screen: one offset throughout (2.00 s), which sound can't confirm: too little of it is shared in the kept parts.");
  });

  it("names a cut that trimmed one track and not the other, and hears it", async () => {
    const slipped = edit(keeps, i => (i === 3 ? 0.2 : 0));
    const [pair] = await timelineSync(slipped, assets, 30, levels, 6);
    expect(pair!.outOfLine).toEqual([{ from: 80, to: 130, offset: 1.8, differsBy: -0.2 }]);
    // The screen starts 0.2 s further into its recording there, so its sound comes 0.2 s early.
    expect(pair!.heard.find(h => h.at > 80 && h.at < 130)?.late).toBeCloseTo(-0.2, 2);
  });

  it.each([30, 60])("names a cut whose screen slipped by a single frame at %i fps", async fps => {
    const [pair] = await timelineSync(edit(keeps, i => (i === 3 ? 1 / fps : 0)), assets, fps, levels);
    expect(pair!.outOfLine).toEqual([{ from: 80, to: 130, offset: expect.closeTo(2 - 1 / fps, 3), differsBy: expect.closeTo(-1 / fps, 3) }]);
  });

  it.each<[string, Partial<MediaClip>]>([
    ["held", { freezeFrame: true }],
    ["reversed", { reverse: true }],
    ["ramped", { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 3, speed: 2, ease: "linear" }] }],
  ])("leaves out a %s piece, with a cut through it or whole, and still names an ordinary one beside it that slipped by a frame", async (_, played) => {
    const names = new Map([["camera", "Camera"], ["screen", "Screen"]]);
    // The screen shows 28 to 34 s of its recording another way over the camera, then plays on in line.
    const shown = (slip = 0) => {
      const tl = emptyTimeline("prj"), video = tl.tracks[0]!;
      tl.tracks = [
        { ...video, id: "v1", clips: [makeMediaClip("camera", 0, 120, 0)] },
        { ...video, id: "v2", clips: [makeMediaClip("screen", 8, 28, 10), makeMediaClip("screen", 28, 34, 30, played), makeMediaClip("screen", 34 + slip, 98, 36)] },
      ];
      return tl;
    };
    const cut = (tl: Timeline) => applyOps(tl, [{ op: "rippleDelete", start: 32, end: 33 }]);
    for (const tl of [cut(shown()), shown()]) {
      const pairs = await timelineSync(tl, assets, 30, levels);
      expect(pairs).toMatchObject([{ reference: "camera", secondary: "screen", outOfLine: [], unheard: 0 }]);
      expect(syncSummary(pairs, names, 30)).toBe("Camera and Screen: placed in line throughout; heard in line at 2 spots, within a frame.");
    }
    const [slipped] = await timelineSync(cut(shown(1 / 30)), [asset("camera"), asset("screen", "video", false)], 30, levels);
    expect(slipped!.outOfLine).toHaveLength(1);
    expect(Math.abs(slipped!.outOfLine[0]!.differsBy)).toBeCloseTo(1 / 30, 3);
  });

  it("leaves B-roll from all over a source unchecked", async () => {
    const camera = [clip("camera", 0, 0, 300)];
    const broll = [clip("broll", 10, 400, 5), clip("broll", 60, 20, 5), clip("broll", 120, 250, 5)];
    expect(await timelineSync(timeline(camera, broll), [asset("camera"), asset("broll")], 30, levels)).toEqual([]);
  });

  it("checks placement alone when one recording has no sound", async () => {
    const [pair] = await timelineSync(edit(keeps), [asset("camera"), asset("screen", "video", false)], 30, levels);
    expect(pair).toMatchObject({ outOfLine: [], heard: [], unheard: 0 });
  });

  it("measures a lag only where there is sound to compare", () => {
    const ref = cameraLevels.slice(1000, 1150);
    expect(lagBetween(ref, cameraLevels.slice(1000 - 25 - 4, 1150 + 25 - 4), 25)).toBeCloseTo(4 / syncRate);
    expect(lagBetween(Array(150).fill(0.2), cameraLevels.slice(0, 200), 25)).toBeUndefined();
  });

  it("verifies drift-compensated multi-cam tracks and switched Program tracks through rippleDelete cuts without double-counting", async () => {
    const driftRate = 1 + 0.0005;
    const driftSpeed = 1 / driftRate;
    const base = envelope(19, 300 * syncRate);
    const cam2Offset = 2;
    const driftLevels = Array.from({ length: 240 * syncRate }, (_, i) => {
      const idx = Math.round(i * driftRate + cam2Offset * syncRate);
      return (base[idx] ?? 0) * 0.6;
    });
    const mcAssets = [
      asset("cam_wide", "video", true),
      asset("cam_drift", "video", true),
      asset("mic_main", "audio", true),
    ];
    const mcLevels = async (mediaId: string, from: number, to: number) => {
      const src = mediaId === "cam_drift" ? driftLevels : base;
      return src.slice(Math.round(from * syncRate), Math.round(to * syncRate));
    };

    const built = buildMulticamTimeline(
      "prj_mc",
      [
        { mediaId: "cam_wide", duration: 200, offset: 0 },
        { mediaId: "cam_drift", duration: 200, offset: cam2Offset, speed: driftSpeed },
      ],
      [{ mediaId: "mic_main", duration: 200, offset: 0 }],
    );
    const switched = applyOps(
      built.timeline,
      switchCameraOps(built.timeline, mcAssets, 30, [{ from: 30, to: 110, mediaId: "cam_drift" }]).ops,
    );
    const cut = applyOps(switched, [
      { op: "rippleDelete", start: 60, end: 75 },
      { op: "rippleDelete", start: 130, end: 145 },
    ]);

    const pairs = await timelineSync(cut, mcAssets, 30, mcLevels);
    expect(pairs.length).toBeGreaterThanOrEqual(2);
    for (const pair of pairs) {
      expect(pair.outOfLine).toEqual([]);
      expect(pair.heard.length).toBeGreaterThan(0);
      expect(pair.heard.every(h => Math.abs(h.late) < 1 / 30)).toBe(true);
    }
    // Program + hidden reference track overlap must not double-count `togetherSeconds`.
    const wideMic = pairs.find(p =>
      (p.reference === "cam_wide" && p.secondary === "mic_main") ||
      (p.reference === "mic_main" && p.secondary === "cam_wide"),
    )!;
    expect(wideMic.togetherSeconds).toBeLessThanOrEqual(171);
  });
});

describe("recordings that start between two steps of the levels", () => {
  /** A room at 1,000 samples a second: syllables and pauses of all lengths. */
  const room = (() => {
    let seed = 917;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647, out = new Float32Array(360 * 1000);
    for (let i = 0; i < out.length;) {
      const syllable = 60 + random() * 180, loud = random() < 0.25 ? 0.005 : 0.1 + random() * 0.5;
      for (let k = 0; k < syllable && i < out.length; k++, i++) out[i] = 0.004 + loud * Math.sin(Math.PI * k / syllable) ** 1.5;
    }
    return out;
  })();
  /** The peaks of a recording of that room that started `start` seconds into it, one a step. */
  const heardFrom = (start: number, gain: number) => Array.from({ length: 340 * syncRate }, (_, step) => {
    const from = Math.round((start + step / syncRate) * 1000);
    return Math.max(...room.subarray(from, from + 1000 / syncRate)) * gain;
  });
  const camera = heardFrom(0, 1);

  it.each([24, 25, 30_000 / 1001, 30, 50, 60_000 / 1001, 60])("hears those laid in line as in line, and names sound that is 40 ms late or more, at %f fps", async fps => {
    const on = (seconds: number) => Math.round(seconds * fps) / fps;
    for (const starts of [2.391, 2.377, 2.4]) {
      const screen = heardFrom(starts, 0.4);
      const check = async (late: number) => {
        // Every cut has the screen as far out, so the placements alone show nothing.
        const cuts = keeps.map(([from, to]) => [on(from + 0.33), on(to)] as [number, number]);
        const [pair] = await timelineSync(edit(cuts, () => screenStartsAfter - starts - late), assets.map(a => ({ ...a, duration: 340 })), fps,
          async (mediaId, from, to) => (mediaId === "screen" ? screen : camera).slice(Math.round(from * syncRate), Math.round(to * syncRate)));
        expect(pair, `${starts} s, ${late} s late`).toMatchObject({ outOfLine: [], unheard: 0 });
        return { said: syncSummary([pair!], new Map([["camera", "Camera"], ["screen", "Screen"]]), fps), furthestOut: Math.max(...pair!.heard.map(h => Math.abs(h.late - late))) };
      };
      const lags = [0, 0.04, 0.06, -0.04];
      const [inLine, ...off] = await Promise.all(lags.map(check));
      expect(inLine!.said, `${starts} s`).toContain("heard in line at 5 spots");
      expect(inLine!.said).toBe(`Camera and Screen: placed in line throughout; heard in line at 5 spots, within ${fps < 45 ? "a frame" : "40 ms"}.`);
      for (const [i, { said }] of off.entries()) expect(said, `${starts} s, ${lags[i + 1]} s late`).toBe(`Camera and Screen: placed in line throughout; heard 5 of 5 spots off by ${fps < 45 ? "30 ms" : "a frame"} or more.`);
      // The sounds are matched in whole steps, so what is said of each spot is right to half of one.
      for (const { furthestOut } of [inLine!, ...off]) expect(furthestOut, `${starts} s`).toBeLessThan(0.5 / syncRate + 0.002);
    }
  });
});
