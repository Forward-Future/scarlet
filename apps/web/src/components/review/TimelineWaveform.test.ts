// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack, type AudioTrackSelection, type MediaAsset, type Timeline } from "@scarlet/timeline";
import type { WaveformResponse } from "@scarlet/shared";
import { api } from "../../lib/client";
import { TimelineWaveform, CLIP_THRESHOLD, audioSpans, cachedPeaks, indexWaveformClips, readLoudness, readPeaks, sourcePeaks, waveformBars, waveformPaths, waveformScale } from "./TimelineWaveform";
import { bindMasterLoudness, bindSpanLoudness, buildLoudnessPlan, levelEffects } from "./waveformEffects";

describe("the source clock of the waveform", () => {
  const media: MediaAsset[] = [{ id: "take", kind: "video", name: "take", path: "take.mp4", hasAudio: true }];

  it.each([false, true])("matches the full scan while moving across cuts, overlapping layers and a new edit (original: %s)", original => {
    const track = makeTrack("video", "picture");
    track.clips = [
      makeMediaClip("take", 20, 24, 6, { reverse: true }),
      makeMediaClip("take", 0, 8, 0, { speedKeyframes: [
        { time: 0, speed: .5, ease: "linear" }, { time: 8, speed: 1.5, ease: "linear" },
      ] }),
      makeMediaClip("take", 30, 34, 10),
    ];
    const second = { ...makeTrack("audio", "other"), clips: [makeMediaClip("take", 50, 53, 7)] };
    const visible = indexWaveformClips();
    for (const tracks of [[track, second], [{ ...track, clips: track.clips.slice(1) }, { ...second, muted: true }]]) {
      const input = { timeline: { ...emptyTimeline("project"), tracks }, media, original };
      for (const [from, to] of [[6, 10], [9, 10], [10, 11], [3.5, 8.5], [0, 14], [14, 15]] as const) {
        expect(audioSpans(input, from, to, visible)).toEqual(audioSpans(input, from, to));
      }
    }
  });

  it.each([false, true])("reverses the peaks, levels and clipping marks (original: %s)", original => {
    const timeline = emptyTimeline("project");
    timeline.tracks[0]!.clips.push(makeMediaClip("take", 3, 7, 10, { reverse: true }));
    const spans = audioSpans({ timeline, media, original }, 10, 14);
    const wave = { mediaId: "take", from: 3, to: 7, peaks: [1, .5, .25, 0], rms: [.5, .25, .125, 0] };
    const bars = waveformBars(spans, new Map([["take", wave]]), 10, 4, 4);
    expect([...bars.peaks]).toEqual([0, .25, .5, 1]);
    expect([...bars.rms]).toEqual([0, .125, .25, .5]);
    expect([...bars.clipped]).toEqual([0, 0, 0, 1]);
  });

  it.each([false, true])("reads and draws the same zoomed ramp window from disk and cache (reverse: %s)", async reverse => {
    const timeline = emptyTimeline("project");
    const id = "ramp-" + reverse;
    const asset = { ...media[0]!, id };
    // The ramp consumes 1.25, 3 and 5.25 source seconds by timeline seconds 1, 2 and 3.
    timeline.tracks[0]!.clips.push(makeMediaClip(id, 10, 18, 30, { reverse, speedKeyframes: [
      { time: 0, speed: 1, ease: "linear" }, { time: 4, speed: 3, ease: "linear" },
    ] }));
    const from = reverse ? 12.75 : 11.25, to = reverse ? 16.75 : 15.25;
    // Put a peak just below the shared boundary of the two visible bars.
    const peaks = Array.from({ length: 16 }, (_, i) => from + i / 4 === (reverse ? 14.75 : 12.75) ? 1 : 0);
    const read = vi.spyOn(api, "waveform").mockResolvedValue({ mediaId: id, from, to, peaks });
    try {
      for (const original of [false, true]) {
        const spans = audioSpans({ timeline, media: [asset], original }, 31, 33);
        const loaded = await readPeaks(spans, 31, 33, () => false);
        expect(read.mock.calls[0]!.slice(0, 4)).toEqual([id, from, to, 400]);
        for (const waves of [loaded, cachedPeaks(spans, 31, 33)]) {
          expect([...waveformBars(spans, waves, 31, 2, 2).peaks]).toEqual(reverse ? [0, 1] : [1, 0]);
        }
      }
      expect(read).toHaveBeenCalledOnce();
    } finally { read.mockRestore(); }
  });

  it("leaves frozen footage silent while preserving sound from other clips", () => {
    const timeline = emptyTimeline("project");
    timeline.tracks[0]!.clips.push(makeMediaClip("take", 0, 4, 0, { freezeFrame: true }));
    expect(audioSpans({ timeline, media, original: true }, 0, 4)).toEqual([]);
    timeline.tracks[0]!.clips.push(makeMediaClip("take", 4, 8, 0));
    expect(audioSpans({ timeline, media }, 0, 4)).toMatchObject([{ sourceIn: 4 }]);
  });
});

it("projects clipped, retimed source peaks into the selected window with gain, fades and gaps", () => {
  const wave = { mediaId: "take", from: 3, to: 7, peaks: [1, .5, .25, .75], rms: [.5, .25, 0, .5] };
  const clip = { id: "take", start: 10, end: 12, sourceIn: 3, speed: 2, gain: .5, fadeIn: .5, fadeOut: .5 };
  const { peaks, rms } = waveformBars([clip], new Map([["take", wave]]), 9.5, 3, 6);
  expect([...peaks]).toEqual([0, .25, .25, .125, .1875, 0]);
  expect([...rms]).toEqual([0, .125, .125, 0, .125, 0]);
});

it("keeps a cut inside one pixel from creating an artificial spike", () => {
  const wave = { mediaId: "take", from: 0, to: 1, peaks: [.5], rms: [.25] };
  const span = { id: "take", start: 0, end: .5, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0 };
  const waves = new Map([["take", wave]]);
  const { peaks, rms } = waveformBars([span, { ...span, start: .5, end: 1 }], waves, 0, 1, 1);
  expect([...peaks]).toEqual([.5]);
  expect([...rms]).toEqual([.25]);
  expect([...waveformBars([span, { ...span, start: .25, end: 1 }], waves, 0, 1, 1).peaks]).toEqual([1]);
});

it("draws Before and After on one scale, so a level change shows as a change in height", () => {
  const wave = { mediaId: "take", from: 0, to: 2, peaks: [.8, .8], rms: [.2, .2] };
  const span = { id: "take", start: 0, end: 2, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0 };
  const waves = new Map([["take", wave]]);
  const after = waveformBars([span], waves, 0, 2, 2).body;
  const before = waveformBars([{ ...span, gain: .5 }], waves, 0, 2, 2).body;
  // On its own, each side scales to the same headroom ceiling (36 / 50) and the 6 dB difference disappears.
  expect(after[0]! * waveformScale(after)).toBeCloseTo(36);
  expect(before[0]! * waveformScale(before)).toBeCloseTo(36);
  // Sharing the louder side's scale, Before draws at half the height.
  expect(before[0]! * waveformScale(before, after)).toBeCloseTo(after[0]! * waveformScale(after, before) / 2);
  expect(waveformScale(new Float32Array([.01]))).toBe(36 / .25);
});

it("draws a clip's keyed level as the render plays it, so a level edit shows on the lane and in Before/After", () => {
  const wave = { mediaId: "take", from: 0, to: 4, peaks: [.5, .5, .5, .5], rms: [.1, .1, .1, .1] };
  const span = { id: "take", start: 10, end: 14, sourceIn: 0, speed: 1, gain: .5, fadeIn: 0, fadeOut: 0 };
  // -6 dB held over the first two seconds, then a ramp to 0 dB at 3 s.
  const levels = [{ time: 0, db: -6.0206, ease: "linear" as const }, { time: 2, db: -6.0206, ease: "linear" as const }, { time: 3, db: 0, ease: "linear" as const }];
  const { peaks } = waveformBars([{ ...span, levels }], new Map([["take", wave]]), 10, 4, 4);
  expect(peaks[0]).toBeCloseTo(.125);
  expect(peaks[1]).toBeCloseTo(.125);
  expect(peaks[2]).toBeCloseTo(.25 * Math.pow(10, -3.0103 / 20));
  expect(peaks[3]).toBeCloseTo(.25);
});

it("draws two sounds that play as loud as tall, whatever their peaks", () => {
  // A raw voice peaks high over its RMS; a mastered read at the same RMS peaks lower.
  const raw = { mediaId: "raw", from: 0, to: 1, peaks: [.12], rms: [.02] };
  const mastered = { mediaId: "mastered", from: 0, to: 1, peaks: [.08], rms: [.02] };
  const span = { start: 0, end: 1, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0 };
  const waves = new Map([["raw", raw], ["mastered", mastered]]);
  const a = waveformBars([{ ...span, id: "raw" }], waves, 0, 1, 1), b = waveformBars([{ ...span, id: "mastered" }], waves, 0, 1, 1);
  expect(a.peaks[0]).toBeGreaterThan(b.peaks[0]!);
  expect(a.body[0]).toBeCloseTo(b.body[0]!);
  expect(a.body[0]).toBeCloseTo(.02 * Math.pow(10, 10 / 20));
  // The body never stands over the peak.
  const loud = waveformBars([{ ...span, id: "x" }], new Map([["x", { mediaId: "x", from: 0, to: 1, peaks: [.05], rms: [.04] }]]), 0, 1, 1);
  expect(loud.body[0]).toBeCloseTo(.05);
});

it("flags only genuine digital clipping and falls back cleanly for peak-only waveforms", () => {
  const span = { id: "take", start: 0, end: 3, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0 };
  // Bar 0: -1 dBFS mastered limiter (0.89), Bar 1: -0.5 dBFS (0.94), Bar 2: true full-scale clip (0.995).
  const wave = { mediaId: "take", from: 0, to: 3, peaks: [.89, .94, .995], rms: [.15, .16, .2] };
  const waves = new Map([["take", wave]]);
  const bars = waveformBars([span], waves, 0, 3, 3);
  expect([...bars.clipped]).toEqual([0, 0, 1]);
  const paths = waveformPaths(bars.body, waveformScale(bars.body), bars.clipped);
  expect(paths.bars).toBeTruthy();
  expect(paths.clips).toBe("M2.5,4v7M2.5,89v7");

  // Lowering a clipped recording clears the clip marker; boosting a hot clip past full scale sets it.
  expect([...waveformBars([{ ...span, gain: .5 }], waves, 0, 3, 3).clipped]).toEqual([0, 0, 0]);
  expect([...waveformBars([{ ...span, gain: 1.2 }], waves, 0, 3, 3).clipped]).toEqual([1, 1, 1]);

  // A quiet background track under healthy dialogue does not fabricate false clips from summed bucket maxes.
  const music = { mediaId: "bed", from: 0, to: 1, peaks: [.18], rms: [.05] };
  const mixed = waveformBars(
    [{ ...span, end: 1 }, { ...span, id: "bed", end: 1 }],
    new Map([["take", { mediaId: "take", from: 0, to: 1, peaks: [.85], rms: [.15] }], ["bed", music]]),
    0, 1, 1,
  );
  expect(CLIP_THRESHOLD).toBeGreaterThan(0.95);
  expect([...mixed.clipped]).toEqual([0]);

  // Legacy peak-only waveforms without RMS still populate `body` rather than going blank.
  const legacy = waveformBars(
    [{ ...span, end: 2 }],
    new Map([["take", { mediaId: "take", from: 0, to: 2, peaks: [.8, 0, 0, 0, .4, .4, .4, .4] }]]),
    0, 2, 2,
  );
  expect([...legacy.rms]).toEqual([0, 0]);
  expect(legacy.body[0]).toBeCloseTo(.4);
  expect(legacy.body[1]).toBeCloseTo(.4);
});

it("answers a window from one read already that holds it as finely, and reads again only when it can't", async () => {
  // The engine's answer: one bucket per hundredth of a second, each the time it starts at.
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000) => ({
    mediaId, from, to, peaks: Array.from({ length: points }, (_, i) => from + i * (to - from) / points),
    rms: Array.from({ length: points }, () => .5) }));
  try {
    const whole = await sourcePeaks("wave_take", 10, 40);
    expect(whole.peaks).toHaveLength(3000);
    // Zoomed in: the same buckets, from the read that holds them.
    const part = await sourcePeaks("wave_take", 12.5, 20.25);
    expect(read).toHaveBeenCalledOnce();
    expect(part).toMatchObject({ from: 12.5, to: 20.25 });
    expect(part.peaks).toHaveLength(775);
    expect(part.peaks[0]).toBeCloseTo(12.5);
    expect(part.rms).toHaveLength(775);
    // Outside it, or finer than it was read, is read anew.
    await sourcePeaks("wave_take", 35, 45);
    await sourcePeaks("wave_other", 12.5, 20.25);
    expect(read).toHaveBeenCalledTimes(3);
    const wide = await sourcePeaks("wave_take", 0, 600);
    expect(wide.peaks).toHaveLength(8192);
    await sourcePeaks("wave_take", 100, 110);
    expect(read).toHaveBeenCalledTimes(5);
    // A new working cut's window, a little shorter than the whole read, asks for nothing either.
    const cut = await sourcePeaks("wave_take", 2, 560);
    expect(read).toHaveBeenCalledTimes(5);
    expect(cut).toMatchObject({ mediaId: "wave_take" });
    expect(cut.from).toBeLessThanOrEqual(2);
    expect(cut.to).toBeGreaterThanOrEqual(560);
    // Back out to a window seen before reads nothing. The windows used last are the ones kept.
    for (let i = 0; i < 20; i++) await sourcePeaks("wave_take", 200 + i, 201 + i);
    read.mockClear();
    await sourcePeaks("wave_take", 0, 600);
    for (let i = 0; i < 20; i++) await sourcePeaks("wave_take", 300 + i, 301 + i);
    await sourcePeaks("wave_take", 0, 600);
    expect(read).toHaveBeenCalledTimes(20);
    expect(read.mock.calls.some(([, from, to]) => from === 0 && to === 600)).toBe(false);
  } finally {
    read.mockRestore();
  }
});

it("keeps small windows from many recordings and reuses the active mix beyond the shared cache budget", async () => {
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000) =>
    ({ mediaId, from, to, peaks: new Array(points).fill(.5) }));
  const mix = (count: number, seconds: number) => Array.from({ length: count }, (_, i) => ({
    id: `mix-${count}-${i}`, track: 0 as const, start: seconds * i, end: seconds * (i + 1),
    sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0,
  }));
  try {
    const small = mix(40, 10);
    await readPeaks(small, 0, 400, () => false);
    expect(read).toHaveBeenCalledTimes(40);
    expect(cachedPeaks(small, 1, 399).size).toBe(40);
    await readPeaks(small, 0, 400, () => false);
    expect(read).toHaveBeenCalledTimes(40);
    const many = mix(70, 90);
    const active = await readPeaks(many, 0, 6300, () => false);
    expect(read).toHaveBeenCalledTimes(110);
    expect(cachedPeaks(many, 0, 6300).size).toBeLessThan(70);
    expect(cachedPeaks(many, 0, 6300, active).size).toBe(70);
    await readPeaks(many, 0, 6300, () => false, active);
    expect(read).toHaveBeenCalledTimes(110);
  } finally { read.mockRestore(); }
});

it("shares adjacent excerpts but preserves detail on distant, reordered and reversed excerpts", async () => {
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000) =>
    ({ mediaId, from, to, peaks: Array.from({ length: points }, (_, i) => from === 3600 ? (i < points / 2 ? 1 : .25) : .5) }));
  const span = { id: "sparse-take", track: 0 as const, gain: 1, fadeIn: 0, fadeOut: 0 };
  const spans = [
    { ...span, start: 0, end: 2, sourceIn: 3602, speed: -1 },
    { ...span, start: 2, end: 3, sourceIn: 0, speed: 1 },
    { ...span, start: 3, end: 4, sourceIn: 2, speed: 1 },
  ];
  try {
    const loaded = await readPeaks(spans, 0, 4, () => false);
    expect(read.mock.calls.map(call => call.slice(0, 4))).toEqual([["sparse-take", 0, 3, 300], ["sparse-take", 3600, 3602, 200]]);
    for (const waves of [loaded, cachedPeaks(spans, 0, 4)]) {
      expect([...waveformBars(spans, waves, 0, 4, 4).peaks]).toEqual([.25, 1, .5, .5]);
    }
    await readPeaks(spans, .2, 3.8, () => false);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { read.mockRestore(); }
});

it("uses a finer cached excerpt even when a coarse overview covers both excerpts", async () => {
  const id = "sparse-overview";
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000) =>
    ({ mediaId, from, to, peaks: new Array(points).fill(from ? .75 : .25) }));
  const span = { id, track: 0 as const, gain: 1, fadeIn: 0, fadeOut: 0, speed: 1 };
  const spans = [{ ...span, start: 0, end: 2, sourceIn: 0 }, { ...span, start: 2, end: 4, sourceIn: 3600 }];
  try {
    await sourcePeaks(id, 0, 3602);
    await sourcePeaks(id, 3600, 3602);
    expect([...waveformBars(spans, cachedPeaks(spans, 0, 4), 0, 4, 4).peaks]).toEqual([.25, .25, .75, .75]);
  } finally { read.mockRestore(); }
});

it("draws each clip's own microphone when one recording plays two", async () => {
  const id = "two-microphones";
  const recording: MediaAsset = { id, kind: "video", name: id, path: id + ".mkv", hasAudio: true, duration: 20 };
  const timeline = emptyTimeline("project");
  timeline.tracks[0]!.clips.push(makeMediaClip(id, 0, 2, 0), makeMediaClip(id, 2, 4, 2, { audioTrack: 1 }), makeMediaClip(id, 4, 6, 4, { audioTrack: "all" }));
  const spans = audioSpans({ timeline, media: [recording] }, 0, 6);
  expect(spans.map(span => span.track)).toEqual([0, 1, "all"]);
  // A clip's own choice comes before the recording's.
  expect(audioSpans({ timeline, media: [{ ...recording, audioTrack: 1 }] }, 0, 6).map(span => span.track)).toEqual([1, 1, "all"]);
  expect(audioSpans({ timeline, media: [{ ...recording, audioTrack: 1 }], original: true }, 0, 6).map(span => span.track)).toEqual([1, 1, "all"]);

  const level = (track?: AudioTrackSelection) => track === "all" ? 1 : track ? .75 : .25;
  const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000, _cachedOnly, _speech, asked) =>
    ({ mediaId, from, to, peaks: new Array(points).fill(level(asked?.audioTrack)) }));
  try {
    const loaded = await readPeaks(spans, 0, 6, () => false);
    expect(read).toHaveBeenCalledTimes(3);
    for (const waves of [loaded, cachedPeaks(spans, 0, 6), cachedPeaks(spans, 0, 6, loaded)]) {
      expect([...waveformBars(spans, waves, 0, 6, 3).peaks]).toEqual([.25, .75, 1]);
    }
    // Both microphones are kept, so drawing them again asks for nothing.
    await readPeaks(spans, .5, 5.5, () => false);
    expect(read).toHaveBeenCalledTimes(3);
  } finally { read.mockRestore(); }
});

it("asks for the track by number, so a read under way when the recording switches tracks stays that track's own", async () => {
  let finishFirst!: (wave: WaveformResponse) => void;
  const first = new Promise<WaveformResponse>(resolve => { finishFirst = resolve; });
  const read = vi.spyOn(api, "waveform")
    .mockImplementationOnce(() => first)
    .mockImplementation(async (mediaId, from, to, points = 1000) => ({ mediaId, from, to, peaks: new Array(points).fill(.5) }));
  try {
    const pending = sourcePeaks("wave_track_inflight", 0, 20, 0);
    const second = await sourcePeaks("wave_track_inflight", 0, 20, 1);
    finishFirst({ mediaId: "wave_track_inflight", from: 0, to: 20, peaks: [.1] });
    await pending;
    expect(read.mock.calls.map(call => call[6])).toEqual([{ audioTrack: 0 }, { audioTrack: 1 }]);
    expect(second.peaks[0]).toBe(.5);
    expect((await sourcePeaks("wave_track_inflight", 0, 20, 0)).peaks[0]).toBe(.1);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});

describe("TimelineWaveform", () => {
  let root: Root;
  let container: HTMLDivElement;
  let heard: 0 | 1 = 0;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(240);
    heard = 0;
    // Track 0 is loud in the first half and silent after; track 1 is the other way round.
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 1000) => ({
      mediaId, from, to,
      peaks: Array.from({ length: points }, (_, i) => ((from + (i + .5) * (to - from) / points) < 10) === (heard === 0) ? .8 : 0),
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const asset = (id: string, extra: Partial<MediaAsset> = {}): MediaAsset => ({
    id, kind: "video", name: id, path: `${id}.mp4`, hash: id, duration: 20, hasAudio: true, status: "ready", ...extra,
  });
  const timelineOf = (mediaId: string): Timeline => {
    const t = emptyTimeline("prj_wave");
    t.tracks[0]!.clips.push(makeMediaClip(mediaId, 0, 20, 0));
    return t;
  };
  const drawn = () => container.querySelector(".timeline-waveform path")?.getAttribute("d");

  it("re-reads and redraws when the recording switches to another audio track", async () => {
    const timeline = timelineOf("wave_track_switch");
    const draw = (media: MediaAsset[]) => act(async () => root.render(createElement(TimelineWaveform, { timeline, media, start: 0, duration: 20 })));
    await draw([asset("wave_track_switch")]);
    const before = drawn();
    expect(before).toBeTruthy();
    expect(api.waveform).toHaveBeenCalledTimes(1);

    heard = 1;
    await draw([asset("wave_track_switch", { audioTrack: 1 })]);
    expect(api.waveform).toHaveBeenCalledTimes(2);
    expect(drawn()).not.toBe(before);

    // A cached window for one track must not answer a sub-window of another track.
    vi.mocked(api.waveform).mockClear();
    await sourcePeaks("wave_track_cache", 0, 20, 0);
    await sourcePeaks("wave_track_cache", 5, 10, 1);
    expect(api.waveform).toHaveBeenCalledTimes(2);
  });

  it("keeps the drawn waveform steady while an unrelated file imports", async () => {
    const timeline = timelineOf("wave_stable_main");
    const loading = vi.fn();
    const draw = (media: MediaAsset[]) => act(async () => root.render(createElement(TimelineWaveform, { timeline, media, start: 0, duration: 20, onLoading: loading })));
    const importing = (fraction: number) => asset("wave_stable_broll", { status: "ingesting", preparation: { stage: "fingerprint", fraction } });

    await draw([asset("wave_stable_main"), importing(.1)]);
    const svg = container.querySelector(".timeline-waveform svg");
    expect(svg).toBeTruthy();
    expect(api.waveform).toHaveBeenCalledTimes(1);
    loading.mockClear();

    let removedSvg = 0, ripples = 0;
    const watch = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.removedNodes) if (node.nodeName.toLowerCase() === "svg") removedSvg++;
        for (const node of record.addedNodes) if (node instanceof Element && node.classList.contains("waveform-ripple")) ripples++;
      }
    });
    watch.observe(container, { childList: true, subtree: true });
    for (const fraction of [.2, .3, .4]) await draw([asset("wave_stable_main"), importing(fraction)]);
    watch.disconnect();

    expect(container.querySelector(".timeline-waveform svg")).toBe(svg);
    expect(removedSvg).toBe(0);
    expect(ripples).toBe(0);
    expect(loading).not.toHaveBeenCalledWith(true);
    expect(api.waveform).toHaveBeenCalledTimes(1);
  });

  it("keeps its bar count when resized while hidden in full screen and re-measures on a visible resize", async () => {
    let width = 240;
    let onResize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(private cb: () => void) {}
      observe() { onResize = this.cb; }
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    const resize = (next: number) => act(async () => { width = next; onResize(); });

    const timeline = timelineOf("wave_hidden_resize");
    await act(async () => root.render(createElement(TimelineWaveform, { timeline, media: [asset("wave_hidden_resize")], start: 0, duration: 20 })));

    const barCount = () => container.querySelector(".timeline-waveform line")?.getAttribute("x2");
    const initialPath = drawn();
    expect(initialPath).toBeTruthy();
    expect(barCount()).toBe("100");

    // Entering full screen hides the lane and widens it to the full window.
    container.style.visibility = "hidden";
    await resize(1440);
    expect(barCount()).toBe("100");
    expect(drawn()).toBe(initialPath);

    // Leaving full screen restores visibility at the original width with no redraw.
    container.style.visibility = "";
    await resize(240);
    expect(barCount()).toBe("100");
    expect(drawn()).toBe(initialPath);

    // A visible width change still re-measures and rebuilds the bars.
    await resize(480);
    expect(barCount()).toBe("200");
    expect(drawn()).not.toBe(initialPath);
  });

  it("draws a single loudness path for healthy audio and adds clip tips only where peaks actually clip", async () => {
    vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to, points = 100) => ({
      mediaId, from, to,
      peaks: Array.from({ length: points }, () => .88),
      rms: Array.from({ length: points }, () => .14),
    }));
    const healthy = timelineOf("wave_healthy_single");
    await act(async () => root.render(createElement(TimelineWaveform, { timeline: healthy, media: [asset("wave_healthy_single")], start: 0, duration: 20 })));
    expect(container.querySelectorAll(".timeline-waveform svg path")).toHaveLength(1);
    expect(container.querySelector(".timeline-waveform .waveform-clip")).toBeNull();

    vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to, points = 100) => ({
      mediaId, from, to,
      peaks: Array.from({ length: points }, (_, i) => i === 50 ? .995 : .75),
      rms: Array.from({ length: points }, () => .14),
    }));
    const clipped = timelineOf("wave_clipped_tips");
    await act(async () => root.render(createElement(TimelineWaveform, { timeline: clipped, media: [asset("wave_clipped_tips")], start: 0, duration: 20 })));
    expect(container.querySelectorAll(".timeline-waveform svg path")).toHaveLength(2);
    expect(container.querySelector(".timeline-waveform .waveform-clip")?.getAttribute("d")).toBeTruthy();
  });

  it("draws a quiet leveled track at the same height as a louder inserted clip without false clip tips", async () => {
    // Main recording is ~20 dB quieter than the inserted clip in the raw files, both leveled to -14 LUFS / -1 dBTP.
    vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to, points = 100) => {
      const quiet = mediaId === "wave_quiet_mic";
      return {
        mediaId, from, to,
        peaks: Array.from({ length: points }, () => quiet ? 0.05 : 0.5),
        rms: Array.from({ length: points }, () => quiet ? 0.015 : 0.15),
      };
    });
    const timeline = emptyTimeline("prj_wave");
    const dialogue = makeTrack("audio", "Dialogue");
    dialogue.effects = [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }];
    dialogue.clips = [makeMediaClip("wave_quiet_mic", 0, 10, 0), makeMediaClip("wave_quiet_mic", 20, 30, 20)];
    const inserted = makeTrack("video", "Clips");
    inserted.clips = [makeMediaClip("wave_loud_insert", 0, 10, 10, {
      effects: [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }],
    })];
    timeline.tracks = [dialogue, inserted];
    const media = [asset("wave_quiet_mic", { duration: 40 }), asset("wave_loud_insert", { duration: 10 })];

    await act(async () => root.render(createElement(TimelineWaveform, { timeline, media, start: 0, duration: 30 })));
    const d = drawn() ?? "";
    const heights = [...d.matchAll(/v([\d.]+)/g)].map(m => Number(m[1]));
    expect(heights.length).toBeGreaterThan(20);
    const first = heights[5]!;
    const middle = heights[Math.floor(heights.length / 2)]!;
    expect(first).toBeGreaterThan(20);
    expect(Math.abs(first - middle) / middle).toBeLessThan(0.05);
    expect(container.querySelector(".timeline-waveform .waveform-clip")).toBeNull();
  });

  it("measures track loudness across off-screen clips so zooming into a quiet pause does not blow up room tone", async () => {
    const read = vi.mocked(api.waveform).mockImplementation(async (mediaId, from, to, points = 100) => ({
      mediaId, from, to,
      peaks: Array.from({ length: points }, (_, i) => {
        const t = from + (i + 0.5) * (to - from) / points;
        return t < 20 ? 0.05 : 0.0005;
      }),
      rms: Array.from({ length: points }, (_, i) => {
        const t = from + (i + 0.5) * (to - from) / points;
        return t < 20 ? 0.015 : 0.00015;
      }),
    }));
    const timeline = emptyTimeline("prj_wave");
    timeline.tracks[0]!.effects = [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }];
    timeline.tracks[0]!.clips = [
      makeMediaClip("wave_track_scope", 0, 20, 0),
      makeMediaClip("wave_track_scope", 20, 30, 20),
    ];
    const media = [asset("wave_track_scope", { duration: 30 })];

    await act(async () => root.render(createElement(TimelineWaveform, { timeline, media, start: 20, duration: 10 })));
    const d = drawn() ?? "";
    const maxHeight = Math.max(0, ...[...d.matchAll(/v([\d.]+)/g)].map(m => Number(m[1])));
    // Room tone is 40 dB under the track's speech, so it stays tiny instead of jumping to full height.
    expect(maxHeight).toBeLessThan(5);

    // An unrelated re-render reuses the cached track measurement without extra reads.
    const calls = read.mock.calls.length;
    await act(async () => root.render(createElement(TimelineWaveform, {
      timeline: { ...timeline, tracks: [...timeline.tracks, makeTrack("video", "Overlay")] }, media, start: 20, duration: 10,
    })));
    expect(read).toHaveBeenCalledTimes(calls);
  });
});

describe("audio effect leveling on waveform bars", () => {
  const media: MediaAsset[] = [
    { id: "fx_quiet", kind: "video", name: "quiet", path: "q.mp4", hash: "hq", duration: 10, hasAudio: true, status: "ready" },
    { id: "fx_bed", kind: "audio", name: "bed", path: "b.wav", hash: "hb", duration: 10, hasAudio: true, status: "ready" },
    { id: "fx_silent", kind: "audio", name: "silent", path: "s.wav", hash: "hs", duration: 10, hasAudio: true, status: "ready" },
  ];

  it("applies compressor makeup, limiter ceiling, expander gating and ignores disabled effects", () => {
    const timeline = emptyTimeline("prj_fx");
    timeline.tracks[0]!.effects = [
      { type: "compressor", params: { thresholdDb: -18, ratio: 2, makeupDb: 18 }, enabled: true },
      { type: "compressor", params: { makeupDb: 30 }, enabled: false },
      { type: "limiter", params: { limitDb: -2 }, enabled: true },
    ];
    timeline.tracks[0]!.clips = [makeMediaClip("fx_quiet", 0, 2, 0)];
    const spans = audioSpans({ timeline, media }, 0, 2);
    const waves = new Map([["fx_quiet", { mediaId: "fx_quiet", from: 0, to: 2, peaks: [0.05, 0.25], rms: [0.015, 0.08] }]]);
    const limited = waveformBars(spans, waves, 0, 2, 2);
    const makeup = Math.pow(10, 18 / 20);
    const ceil = Math.pow(10, -2 / 20);
    expect(limited.peaks[0]).toBeCloseTo(0.05 * makeup, 4);
    expect(limited.peaks[1]).toBeCloseTo(ceil, 4);
    expect([...limited.clipped]).toEqual([0, 0]);

    // Without the limiter, the boosted peak clips.
    timeline.tracks[0]!.effects = [{ type: "compressor", params: { thresholdDb: -18, ratio: 2, makeupDb: 18 }, enabled: true }];
    const unlimited = waveformBars(audioSpans({ timeline, media }, 0, 2), waves, 0, 2, 2);
    expect([...unlimited.clipped]).toEqual([0, 1]);

    // Original comparison mode leaves source peaks untouched.
    const raw = waveformBars(audioSpans({ timeline, media, original: true }, 0, 2), waves, 0, 2, 2);
    expect(raw.peaks[0]).toBeCloseTo(0.05, 4);

    // Expander attenuates quiet samples under threshold (-24 dBFS ≈ 0.063) without lowering loud ones (0.08).
    timeline.tracks[0]!.effects = [{ type: "expander", params: { thresholdDb: -24, ratio: 2, rangeDb: -12 }, enabled: true }];
    const expanded = waveformBars(audioSpans({ timeline, media }, 0, 2), waves, 0, 2, 2);
    expect(expanded.rms[0]).toBeLessThan(0.015);
    expect(expanded.rms[1]).toBeCloseTo(0.08, 4);
  });

  it("runs clip loudnorm before clip volume, avoids double-boosting after makeup gain, and honors master effects", async () => {
    const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 100) => {
      if (mediaId === "fx_silent") return { mediaId, from, to, peaks: new Array(points).fill(0), rms: new Array(points).fill(0) };
      const rms = mediaId === "fx_bed" ? 0.05 : 0.01;
      return { mediaId, from, to, peaks: new Array(points).fill(rms * 3), rms: new Array(points).fill(rms) };
    });
    try {
      const timeline = emptyTimeline("prj_fx");
      // Compressor makeup (+12 dB) before loudnorm (-14 LUFS) should yield the same -14 LUFS output, not +12 dB extra.
      timeline.tracks[0]!.clips = [
        makeMediaClip("fx_quiet", 0, 2, 0, {
          effects: [
            { type: "compressor", params: { thresholdDb: 0, ratio: 1, makeupDb: 12 }, enabled: true },
            { type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true },
          ],
        }),
        makeMediaClip("fx_bed", 0, 2, 2, {
          volume: 0.1,
          effects: [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }],
        }),
        makeMediaClip("fx_silent", 0, 2, 4, {
          effects: [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }],
        }),
      ];
      timeline.audioEffects = [{ type: "limiter", params: { limitDb: -1 }, enabled: true }];

      const spans = audioSpans({ timeline, media }, 0, 6);
      const waves = await readPeaks(spans, 0, 6, () => false);
      const plan = buildLoudnessPlan(timeline, media, 0, 6);
      const levels = await readLoudness(plan, undefined, () => false, waves);
      const master = bindMasterLoudness(levelEffects(timeline.audioEffects, "m"), levels?.shown);
      const bars = waveformBars(bindSpanLoudness(spans, levels?.shown), waves, 0, 6, 3, master);
      const expectedRms = Math.sqrt(Math.pow(10, (-14 + 0.691) / 10) / 2);
      expect(bars.rms[0]).toBeCloseTo(expectedRms, 3);
      expect(bars.rms[1]).toBeCloseTo(expectedRms * 0.1, 3);
      expect(bars.rms[2]).toBe(0);
      expect([...bars.clipped]).toEqual([0, 0, 0]);

      // A clip pushed past full scale by clip volume is cleared from clipping by a master limiter.
      const hot = emptyTimeline("prj_fx");
      hot.tracks[0]!.clips = [makeMediaClip("fx_quiet", 0, 2, 0, {
        volume: 1.5,
        effects: [{ type: "loudnorm", params: { i: -14, tp: -1, measured: -34 }, enabled: true }],
      })];
      const hotWaves = new Map([["fx_quiet", { mediaId: "fx_quiet", from: 0, to: 2, peaks: [0.2], rms: [0.05] }]]);
      expect([...waveformBars(audioSpans({ timeline: hot, media }, 0, 2), hotWaves, 0, 2, 1).clipped]).toEqual([1]);
      hot.audioEffects = [{ type: "limiter", params: { limitDb: -1 }, enabled: true }];
      const masterLimited = waveformBars(audioSpans({ timeline: hot, media }, 0, 2), hotWaves, 0, 2, 1, levelEffects(hot.audioEffects, "m"));
      expect([...masterLimited.clipped]).toEqual([0]);
      expect(masterLimited.peaks[0]).toBeCloseTo(Math.pow(10, -1 / 20), 4);
    } finally { read.mockRestore(); }
  });

  it("shares one track loudness scope across split expanded-cut slices and resolves master loudnorm", async () => {
    const read = vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to, points = 100) => ({
      mediaId, from, to,
      peaks: Array.from({ length: points }, (_, i) => from + (i + 0.5) * (to - from) / points < 5 ? 0.05 : 0.0005),
      rms: Array.from({ length: points }, (_, i) => from + (i + 0.5) * (to - from) / points < 5 ? 0.015 : 0.00015),
    }));
    try {
      const splitMedia: MediaAsset[] = [{ id: "fx_split", kind: "video", name: "s", path: "s.mp4", hash: "hsp", duration: 10, hasAudio: true, status: "ready" }];
      const effects = [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }];
      const timeline = emptyTimeline("prj_fx");
      // Two track slices with the same id and effects (as expandCut produces around an expanded cut).
      timeline.tracks = [
        { ...makeTrack("audio", "Dialogue"), id: "v2_dialogue", effects, clips: [makeMediaClip("fx_split", 0, 5, 0)] },
        { ...makeTrack("audio", "Dialogue"), id: "v2_dialogue", effects, clips: [makeMediaClip("fx_split", 5, 10, 8)] },
      ];
      const spans = audioSpans({ timeline, media: splitMedia }, 8, 13);
      const waves = await readPeaks(spans, 8, 13, () => false);
      const plan = buildLoudnessPlan(timeline, splitMedia, 8, 13);
      expect(plan?.tasks).toHaveLength(1);
      const levels = await readLoudness(plan, undefined, () => false, waves);
      const bars = waveformBars(bindSpanLoudness(spans, levels.shown), waves, 8, 5, 1);
      // Quiet second half uses the first half's speech loudness rather than amplifying itself to -14 LUFS.
      expect(bars.rms[0]).toBeLessThan(0.01);

      // Master loudnorm scales after clip volumes.
      const masterTl = emptyTimeline("prj_fx");
      masterTl.tracks[0]!.clips = [makeMediaClip("fx_split", 0, 5, 0, { volume: 0.5 })];
      masterTl.audioEffects = [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }];
      const mSpans = audioSpans({ timeline: masterTl, media: splitMedia }, 0, 5);
      const mWaves = await readPeaks(mSpans, 0, 5, () => false);
      const mPlan = buildLoudnessPlan(masterTl, splitMedia, 0, 5);
      const mLevels = await readLoudness(mPlan, undefined, () => false, mWaves);
      const mBars = waveformBars(mSpans, mWaves, 0, 5, 1, bindMasterLoudness(levelEffects(masterTl.audioEffects, "m"), mLevels.shown));
      expect(mBars.rms[0]).toBeCloseTo(Math.sqrt(Math.pow(10, (-14 + 0.691) / 10) / 2), 2);
    } finally { read.mockRestore(); }
  });
});
