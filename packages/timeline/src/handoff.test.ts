import { describe, expect, it } from "vitest";
import {
  applyOps, createProject, emptyTimeline, exactRate, handoffFileNames, handoffLosses, handoffReadMe, makeMediaClip,
  makeTrack, timecodeFrames, timeReferenceStart, toFcpxml, toOtio, toPremiereXml, timelineFromKeepRanges, trackLayers, type HandoffSource,
  type MediaClip, type Timeline,
} from "./index.js";

const source = (over: Partial<HandoffSource> = {}): HandoffSource => ({
  url: "file:///Users/me/Edit/Media/cam.mov", fileName: "cam.mov", hasVideo: true, hasAudio: true,
  rate: { num: 30000, den: 1001 }, width: 1920, height: 1080, audioChannels: 2, audioRate: 48000, duration: 600, ...over,
});

function project30() {
  const project = createProject("Interview", { fps: 30000 / 1001 });
  project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30000 / 1001, hasAudio: true });
  return project;
}

/** An FCPXML time, "1001/30000s", in seconds. */
const time = (text: string) => {
  const [n, d = 1] = text.replace("s", "").split("/").map(Number);
  return n! / d;
};

describe("rates and timecode", () => {
  it("takes a measured rate to the standard rate it is, and says when it isn't one", () => {
    expect(exactRate(29.97)).toEqual({ rate: { num: 30000, den: 1001 }, standard: true });
    expect(exactRate(25)).toEqual({ rate: { num: 25, den: 1 }, standard: true });
    expect(exactRate(29.83).standard).toBe(false);
  });

  it("counts timecode in frames, dropping frame numbers for drop-frame", () => {
    expect(timecodeFrames("01:00:00:00", { num: 25, den: 1 })).toBe(90000);
    expect(timecodeFrames("00:01:00;02", { num: 30000, den: 1001 })).toBe(1800);
    expect(timecodeFrames("01:00:00;00", { num: 30000, den: 1001 })).toBe(107892);
    expect(timecodeFrames("not a timecode", { num: 25, den: 1 })).toBeUndefined();
  });

  it("names the copies so two files can't take one name", () => {
    expect(handoffFileNames(["cam.mov", "Cam.mov", "a/b:c.wav", ""])).toEqual(["cam.mov", "Cam 2.mov", "a b c.wav", "Media"]);
  });

  it("keeps names that differ only in Unicode composition apart, as macOS compares them", () => {
    expect(handoffFileNames(["Café.mov", "Cafe\u0301.mov", "CAFE\u0301.MOV"]))
      .toEqual(["Café.mov", "Cafe\u0301 2.mov", "CAFE\u0301 3.MOV"]);
  });

  it("numbers copies whose names a case-insensitive Mac reads alike even after lowercasing", () => {
    expect(handoffFileNames(["Straße.mov", "STRASSE.mov", "STRAẞE.MOV", "ος.wav", "οσ.wav"]))
      .toEqual(["Straße.mov", "STRASSE 2.mov", "STRAẞE 3.MOV", "ος.wav", "οσ 2.wav"]);
  });

  it("names the copies as Windows will write them: no trailing dots or spaces, no device names", () => {
    expect(handoffFileNames(["take.mov. ", "notes. . ", "CON.mov", "nul", "Com1.tar.gz", "lpt9.wav", "console.mov", "aux.mov"]))
      .toEqual(["take.mov", "notes", "CON_.mov", "nul_", "Com1_.tar.gz", "lpt9_.wav", "console.mov", "aux_.mov"]);
  });

  it("shortens names no drive can hold, between letters, and keeps them apart with their endings", () => {
    const bytes = (name: string) => new TextEncoder().encode(name).length;
    const long = "a".repeat(300), names = handoffFileNames([`${long}.mov`, `${long}.mov`, `${"é".repeat(200)}.mov`, `${"🎬".repeat(70)}.mp4`, `Mr. ${long}`, `${"a".repeat(251)}.mov`]);
    expect(names.map(name => bytes(name) <= 255)).toEqual(names.map(() => true));
    expect(new Set(names).size).toBe(names.length);
    expect(names[0]).toMatch(/^a{251}\.mov$/);
    expect(names[1]).toMatch(/^a+ 2\.mov$/);
    expect(names[2]).toMatch(/^é+\.mov$/);
    expect(names[3]).toMatch(/^(🎬)+\.mp4$/u);
    expect(names[4]).toMatch(/^Mr\. a+$/);
    // One that fits is left as it is, and one that would clash with a shortened name is numbered like any other.
    expect(names[5]).toMatch(/^a+ 3\.mov$/);
    expect(handoffFileNames([`${"a".repeat(251)}.mov`])).toEqual([`${"a".repeat(251)}.mov`]);
  });
});

describe("FCPXML", () => {
  /** Each clip's framing: its fixed position and scale, and the keys of what moves, as [seconds on the clip's clock, value]. */
  const moves = (xml: string) => [...xml.matchAll(/<adjust-transform position="([^"]+)" scale="([^"]+)"[^>]*?(?:\/>|>([\s\S]*?)<\/adjust-transform>)/g)]
    .map(([, position, scale, params = ""]) => ({ position, scale, keys: Object.fromEntries(
      [...params.matchAll(/<param name="(\w+)">([\s\S]*?)<\/param>/g)].map(([, name, keys]) =>
        [name, [...keys!.matchAll(/<keyframe time="([^"]+)" value="([^"]+)"/g)].map(([, at, value]) => [time(at!), value])])) }));

  it("lays the first video track on the storyline and the others in lanes, on whole frames", () => {
    const project = project30();
    const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 1, end: 3 }, { start: 5, end: 8 }]);
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    expect(xml).toContain('<fcpxml version="1.10">');
    expect(xml).toContain('<format id="r1" name="FFVideoFormat1080p2997" frameDuration="1001/30000s" width="1920" height="1080"/>');
    expect(xml).toContain('src="file:///Users/me/Edit/Media/cam.mov"');
    // Two clips on the storyline, the second right after the first.
    const clips = [...xml.matchAll(/<asset-clip [^>]*>/g)].map(m => m[0]);
    expect(clips).toHaveLength(2);
    expect(clips[0]).toContain('offset="0s"');
    expect(clips[1]).toMatch(/offset="60060\/30000s"|offset="1001\/500s"/);
    // Every time is a whole number of frames of 1001/30000 s.
    for (const [, n, d] of xml.matchAll(/="(\d+)\/(\d+)s"/g)) expect((Number(n) * 30000 / Number(d)) % 1001).toBe(0);
  });

  it("anchors a caption before markers on the first frame of a gap and the following shot", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 1, 0), makeMediaClip("cam", 7, 8, 2)];
    const captions = makeTrack("caption", "Captions", "cap");
    for (const [time, text] of [[1, "gap"], [2, "shot"]] as const) {
      captions.clips.push({ id: text, kind: "caption", enabled: true, timelineIn: time, timelineOut: time + 0.5, text });
      tl.markers.push({ id: text + "-mark", time, kind: "chapter", text: text + " marker", resolved: false });
    }
    tl.tracks.push(captions);
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    const gap = xml.slice(xml.indexOf("<gap "), xml.indexOf("</gap>"));
    expect(gap).toMatch(/<text>gap<\/text>[\s\S]*value="gap marker"/);
    expect(gap).not.toContain("shot marker");
    expect(xml.slice(xml.indexOf("</gap>"))).toMatch(/<asset-clip [\s\S]*<text>shot<\/text>[\s\S]*value="shot marker"/);
  });

  it("starts each clip at the footage's own timecode", () => {
    const project = project30();
    const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 2, end: 4 }]);
    const xml = toFcpxml(project, tl, new Map([["cam", source({ timecode: { frames: 107892, rate: { num: 30000, den: 1001 }, dropFrame: true } })]]));
    // 01:00:00;00 is 107892 frames; the clip reads from 2 s (60 frames) after it.
    expect(xml).toMatch(/<asset id="r\d+" name="cam.mov" start="(107892\*1001|26999973\/250)s|<asset id="r\d+" name="cam.mov" start="\d+\/\d+s"/);
    const start = /<asset-clip [^>]*start="(\d+)\/(\d+)s"/.exec(xml)!;
    expect(Number(start[1]) / Number(start[2])).toBeCloseTo((107892 + 60) * 1001 / 30000, 9);
  });

  it("carries zooms, reframes, opacity, fades and volume, and connects sound and pictures above and below", () => {
    const project = project30();
    project.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 600 });
    const tl: Timeline = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { volume: 0 })];
    const top = makeTrack("video", "Inset", "v2");
    top.clips = [makeMediaClip("cam", 20, 24, 2, { id: "inset", volume: 0, opacity: 0.5, videoFadeIn: 0.5,
      transform: { x: 0.25, y: -0.25, scale: 0.4, rotation: 90, cropLeft: 0.1, cropRight: 0, cropTop: 0.05, cropBottom: 0 },
      keyframes: [{ time: 0, transform: { scale: 0.4 }, ease: "linear" }, { time: 2, transform: { scale: 0.6 }, ease: "easeInOut" }] })];
    tl.tracks.splice(1, 0, top);
    tl.tracks[2]!.clips = [makeMediaClip("mic", 0, 10, 0, { volume: 0.5, audioFadeIn: 0.1 })];
    const xml = toFcpxml(project, tl, new Map([["cam", source()], ["mic", source({ url: "file:///m/mic.wav", fileName: "mic.wav", hasVideo: false, rate: undefined, width: undefined, height: undefined })]]));
    // The silent camera keeps only its picture; the microphone hangs below the storyline.
    expect(xml).toMatch(/<asset-clip [^>]*name="cam.mov"[^>]*srcEnable="video"/);
    expect(xml).toMatch(/<asset-clip [^>]*lane="-1"[^>]*name="mic.wav"/);
    expect(xml).toContain('<adjust-volume amount="-6.0206dB">');
    expect(xml).toContain('<fadeIn type="linear"');
    // The inset sits above, reframed, cropped, half see-through, fading in and zooming.
    expect(xml).toMatch(/<asset-clip [^>]*lane="1"/);
    expect(xml).toContain('position="44.4444 25"');
    expect(xml).toContain('rotation="-90"');
    expect(xml).toContain('<crop-rect left="17.7778" right="0" top="5" bottom="0"/>');
    expect(xml).toContain('<adjust-blend amount="0.5">');
    expect(xml).toMatch(/<param name="scale">[\s\S]*value="0.6 0.6" interp="ease" curve="smooth"/);
  });

  it("writes captions, markers and disabled clips", () => {
    const project = project30();
    const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 10 }]);
    tl.tracks[0]!.clips.push({ ...makeMediaClip("cam", 20, 22, 10), enabled: false });
    const captions = makeTrack("caption", "Captions", "cap");
    captions.clips = [{ id: "c", kind: "caption", enabled: true, timelineIn: 1, timelineOut: 2, text: "Fish & chips <3" }];
    tl.tracks.push(captions);
    tl.markers = [
      { id: "m1", time: 4, kind: "chapter", text: "Part two", resolved: false },
      { id: "m2", time: 5, kind: "todo", text: "Fix", resolved: false },
    ];
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    expect(xml).toContain('role="SRT?captionFormat=SRT.en"');
    expect(xml).toContain("<text>Fish &amp; chips &lt;3</text>");
    expect(xml).toMatch(/<chapter-marker start="[^"]+" duration="1001\/30000s" value="Part two"\/>/);
    expect(xml).toMatch(/<marker [^>]*value="Fix" completed="0"\/>/);
    expect(xml).toMatch(/<asset-clip [^>]*enabled="0"/);
  });

  it("retimes a clip that plays at another speed", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 10, 14, 0, { speed: 2 })];
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    expect(xml).toContain("<timeMap>");
    const clip = /<asset-clip [^>]*start="(\d+)(?:\/(\d+))?s" duration="(\d+)\/(\d+)s"/.exec(xml)!;
    // Its own clock runs at half the footage's: 10 s in (frame 300, 10.01 s at 29.97) is 5 s on it, and it lasts 2 s.
    expect(Number(clip[1]) / Number(clip[2] ?? 1)).toBeCloseTo(300 * 1001 / 30000 / 2, 9);
    expect(Number(clip[3]) / Number(clip[4])).toBeCloseTo(2, 2);
  });

  it("starts a retimed clip on a whole frame, and maps its clock at the speed its length was counted at", () => {
    const project = createProject("Interview", { fps: 30 });
    project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30, hasAudio: true });
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 101 / 30, 101 / 30 + 3, 0, { speed: 1.5 }), makeMediaClip("cam", 20, 22.0015, 2, { speed: 1.0005 })];
    const xml = toFcpxml(project, tl, new Map([["cam", source({ rate: { num: 30, den: 1 } })]]));
    const clips = [...xml.matchAll(/<asset-clip [^>]*start="(\d+)(?:\/(\d+))?s"[^>]*>\s*<timeMap>\s*<timept [^>]*\/>\s*<timept time="(\d+)(?:\/(\d+))?s" value="(\d+)(?:\/(\d+))?s"/g)];
    expect(clips).toHaveLength(2);
    const [first, second] = clips.map(m => m.slice(1).map(v => Number(v ?? 1)) as number[]);
    // 101 frames into the footage at 1.5x is 67.33 frames on the clip's clock: it starts on frame 67, not at 101/45 s.
    const startFrames = first![0]! * 30 / first![1]!;
    expect(startFrames).toBe(67);
    // The time map's speed is the clip's own, exactly.
    expect((first![4]! / first![5]!) / (first![2]! / first![3]!)).toBe(1.5);
    expect((second![4]! / second![5]!) / (second![2]! / second![3]!)).toBeCloseTo(1.0005, 9);
    for (const [, n, d] of xml.matchAll(/(?:start|offset|duration|time)="(\d+)\/(\d+)s"/g)) expect((Number(n) * 30 / Number(d)) % 1).toBe(0);
  });

  it("keeps a separate recorder's small speed correction over an hour and in later takes, in numbers Final Cut can hold", () => {
    for (const fps of [30, 30000 / 1001, 60000 / 1001]) for (const speed of [1.00005, 0.99995, 1.000037]) {
      const project = createProject("Interview", { fps });
      project.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 3601 });
      const takes = [makeMediaClip("mic", 0, 3600 * speed, 0, { speed }),
        ...[1200.02, 1800.02, 2400.02, 3000.02].map((from, i) => makeMediaClip("mic", from, from + 10 * speed, 3600 + i * 10, { speed }))];
      const tl = emptyTimeline(project.id);
      tl.tracks[1]!.clips = takes;
      const xml = toFcpxml(project, tl, new Map([["mic", source({ hasVideo: false, rate: undefined, duration: 3601 })]]));
      const written = [...xml.matchAll(/<asset-clip ([^>]*)>\s*<timeMap>\s*<timept time="0s" value="0s"[^>]*\/>\s*<timept time="([^"]+)" value="([^"]+)"/g)]
        .map(([, clip, at, value]) => ({ start: time(/ start="([^"]+)"/.exec(clip!)?.[1] ?? "0s"), speed: time(value!) / time(at!) }));
      expect(written).toHaveLength(takes.length);
      expect(Math.abs(written[0]!.speed - speed) * 3600, `${speed} at ${fps} fps`).toBeLessThan(0.001);
      // Each take starts on a whole frame: the one nearest where Scarlet starts reading.
      const off = written.map((clip, i) => Math.abs(clip.start * clip.speed - takes[i]!.sourceIn) * fps);
      expect(Math.max(...off), `${speed} at ${fps} fps: ${off.map(frames => frames.toFixed(2)).join(", ")} frames off`).toBeLessThan(0.5);
      for (const [, , d] of xml.matchAll(/="(\d+)\/(\d+)s"/g)) expect(Number(d)).toBeLessThan(2 ** 31);
    }
  });

  it("carries a cut zoom on from where it had got to on each side of the cut", () => {
    const project = createProject("Interview", { fps: 30 });
    project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30, hasAudio: true });
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { keyframes: [
      { time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 10, transform: { scale: 2 }, ease: "linear" }] })];
    const cut = applyOps(tl, [{ op: "rippleDelete", start: 4, end: 6 }]);
    expect(moves(toFcpxml(project, cut, new Map([["cam", source({ rate: { num: 30, den: 1 } })]])))).toEqual([
      { position: "0 0", scale: "1 1", keys: { scale: [[0, "1 1"], [4, "1.4 1.4"]] } },
      { position: "0 0", scale: "1.6 1.6", keys: { scale: [[6, "1.6 1.6"], [10, "2 2"]] } },
    ]);
  });

  it("moves from the clip's own framing when a key leaves a property out, and holds what never changes", () => {
    const project = createProject("Interview", { fps: 30 });
    project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30, hasAudio: true });
    const tl = emptyTimeline(project.id);
    const shot = (at: number, keyframes: MediaClip["keyframes"]) => makeMediaClip("cam", 0, 3, at, { keyframes });
    tl.tracks[0]!.clips = [
      shot(0, [{ time: 0, transform: { scale: 1.5 }, ease: "linear" }, { time: 2, transform: { scale: 1.5, x: 0.25 }, ease: "linear" }]),
      shot(3, [{ time: 0, transform: { x: 0.25 }, ease: "linear" }, { time: 2, transform: { x: 0.25, scale: 1.8 }, ease: "linear" }]),
      // Two keys on one frame are one: the later, as Scarlet plays it from that frame.
      shot(6, [{ time: 0, transform: { rotation: 0 }, ease: "linear" }, { time: 1, transform: { rotation: 10 }, ease: "linear" },
        { time: 1.001, transform: { rotation: 20 }, ease: "linear" }]),
    ];
    expect(moves(toFcpxml(project, tl, new Map([["cam", source({ rate: { num: 30, den: 1 } })]])))).toEqual([
      { position: "0 0", scale: "1.5 1.5", keys: { position: [[0, "0 0"], [2, "44.4444 0"]] } },
      { position: "44.4444 0", scale: "1 1", keys: { scale: [[0, "1 1"], [2, "1.8 1.8"]] } },
      { position: "0 0", scale: "1 1", keys: { rotation: [[0, "0"], [1, "-20"]] } },
    ]);
  });

  it("keeps a held frame silent, on a picture track and on a sound track", () => {
    const project = project30();
    project.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 600 });
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 5, 0, { label: "before", volume: 0.5 }),
      makeMediaClip("cam", 5, 8, 5, { label: "hold", volume: 0.5, freezeFrame: true }),
      makeMediaClip("cam", 5, 10, 8, { label: "after", volume: 0.5 }),
    ];
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { label: "sound" }), makeMediaClip("mic", 5, 8, 5, { label: "held sound", freezeFrame: true })];
    const sources = new Map([["cam", source()], ["mic", source({ hasVideo: false, rate: undefined })]]);
    const xml = toFcpxml(project, tl, sources);
    const clip = (name: string) => new RegExp(`<asset-clip [^>]*name="${name}"[\\s\\S]*?</asset-clip>|<asset-clip [^>]*name="${name}"[^>]*/>`).exec(xml)![0];
    for (const name of ["before", "after"]) {
      expect(clip(name)).not.toContain('srcEnable="video"');
      expect(clip(name)).toContain("<adjust-volume");
    }
    expect(clip("hold")).toContain('srcEnable="video"');
    expect(clip("hold")).not.toContain("<adjust-volume");
    expect(clip("hold")).not.toMatch(/name="hold"[^>]*enabled="0"/);
    expect(clip("sound")).not.toContain('enabled="0"');
    expect(clip("held sound")).toContain('enabled="0"');
    // OTIO leaves silent clips out of its sound tracks.
    const otio = toOtio(project, tl, { sources }) as { tracks: { children: Array<{ kind: string; children: Array<{ name: string }> }> } };
    expect(otio.tracks.children.filter(t => t.kind === "Audio").flatMap(t => t.children.map(c => c.name)).filter(Boolean)).toEqual(["sound", "before", "after"]);
  });

  it("plays only the sound of a hidden picture track that is heard, and turns off one that isn't", () => {
    const project = project30();
    const tl: Timeline = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "main" })];
    const heard = { ...makeTrack("video", "Heard", "v2"), hidden: true, clips: [makeMediaClip("cam", 20, 24, 2, { label: "heard" })] };
    const silent = { ...makeTrack("video", "Silent", "v3"), hidden: true, clips: [makeMediaClip("cam", 30, 34, 2, { label: "silent", volume: 0 })] };
    const muted = { ...makeTrack("video", "Muted", "v4"), hidden: true, muted: true, clips: [makeMediaClip("cam", 40, 44, 2, { label: "muted" })] };
    tl.tracks.splice(1, 0, heard, silent, muted);
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    const clip = (name: string) => new RegExp(`<asset-clip [^>]*name="${name}"[^>]*>`).exec(xml)![0];
    expect(clip("heard")).toContain('srcEnable="audio"');
    expect(clip("heard")).not.toContain('enabled="0"');
    for (const name of ["silent", "muted"]) expect(clip(name)).toContain('enabled="0"');
    // A hidden main track is heard but not seen too.
    tl.tracks[0]!.hidden = true;
    const hiddenMain = /<asset-clip [^>]*name="cam.mov"[^>]*>/.exec(toFcpxml(project, tl, new Map([["cam", source()]])))![0];
    expect(hiddenMain).toContain('srcEnable="audio"');
  });

  it("places a still image as a video on a format with no frame rate", () => {
    const project = project30();
    project.media.push({ id: "logo", kind: "image", name: "logo.png", path: "logo.png", duration: 0, width: 800, height: 600 });
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0)];
    tl.tracks.splice(1, 0, { ...makeTrack("video", "Logo", "v2"), clips: [makeMediaClip("logo", 0, 3, 2, { label: "Logo" })] });
    const still = source({ url: "file:///m/logo.png", fileName: "logo.png", still: true, hasAudio: false, rate: undefined, width: 800, height: 600, duration: 0 });
    const xml = toFcpxml(project, tl, new Map([["cam", source()], ["logo", still]]));
    expect(xml).toMatch(/<format id="(r\d+)" name="FFVideoFormatRateUndefined" width="800" height="600"\/>/);
    expect(xml).toMatch(/<asset id="r\d+" name="logo.png" start="0s" duration="0s" hasVideo="1"/);
    expect(xml).toMatch(/<video ref="r\d+" lane="1" offset="[^"]+" name="Logo" duration="90\/30000s|<video ref="r\d+" lane="1" offset="[^"]+" name="Logo" duration="\d+\/\d+s"/);
    expect(xml).not.toMatch(/<asset-clip [^>]*name="Logo"/);
  });

  it("writes predefined FFVideoFormat names for standard resolutions and FFVideoFormatRateUndefined for custom ones", () => {
    const cases: Array<{ width: number; height: number; fps: number; name: string; frameDuration: string }> = [
      { width: 3840, height: 2160, fps: 30, name: "FFVideoFormat3840x2160p30", frameDuration: "1/30s" },
      { width: 3840, height: 2160, fps: 24000 / 1001, name: "FFVideoFormat3840x2160p2398", frameDuration: "1001/24000s" },
      { width: 1920, height: 1080, fps: 60000 / 1001, name: "FFVideoFormat1080p5994", frameDuration: "1001/60000s" },
      { width: 1280, height: 720, fps: 25, name: "FFVideoFormat720p25", frameDuration: "1/25s" },
      { width: 4096, height: 2160, fps: 24, name: "FFVideoFormat4096x2160p24", frameDuration: "1/24s" },
      { width: 1080, height: 1920, fps: 30, name: "FFVideoFormatRateUndefined", frameDuration: "1/30s" },
      { width: 3840, height: 2160, fps: 120, name: "FFVideoFormatRateUndefined", frameDuration: "1/120s" },
    ];
    for (const c of cases) {
      const project = createProject("Format test", { width: c.width, height: c.height, fps: c.fps });
      project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 10, fps: c.fps, hasAudio: true });
      const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 5 }]);
      const rate = exactRate(c.fps).rate;
      const xml = toFcpxml(project, tl, new Map([["cam", source({ rate, width: c.width, height: c.height })]]));
      expect(xml).toContain(`<format id="r1" name="${c.name}" frameDuration="${c.frameDuration}" width="${c.width}" height="${c.height}"/>`);
    }
  });
});

describe("OTIO for a hand-off", () => {
  it("links the copies and counts from their timecode", () => {
    const project = project30();
    const tl = { ...timelineFromKeepRanges(project.id, "cam", [{ start: 1, end: 3 }, { start: 5, end: 8 }]), version: "v1" };
    const tc = source({ timecode: { frames: 107892, rate: { num: 30000, den: 1001 }, dropFrame: true } });
    const otio = toOtio(project, tl, { sources: new Map([["cam", tc]]) }) as { tracks: { children: Array<{ name: string; children: Array<{ source_range: { start_time: { value: number } }; media_references: { DEFAULT_MEDIA: { target_url: string } } }> }> } };
    const [v1, , sound] = otio.tracks.children;
    expect(sound!.name).toBe("V1 sound");
    expect(v1!.children[0]!.media_references.DEFAULT_MEDIA.target_url).toBe("file:///Users/me/Edit/Media/cam.mov");
    expect(v1!.children[0]!.source_range.start_time.value).toBe(107892 + 30);
  });

  it("starts a recorder's shots on the same frame of its file as the other timeline files do, though the file starts between two", () => {
    // The project settings offer 29.97, a hair under the exact rate that a file's start is counted at.
    for (const fps of [25, 30000 / 1001, 29.97]) for (const samples of [1_728_000_768, 1_728_001_344, 3_000_000_123]) {
      const project = createProject("Interview", { fps }), { rate } = exactRate(fps);
      project.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 60 });
      const tl = emptyTimeline(project.id);
      tl.tracks[1]!.clips = [10.2, 200.45, 300.5, 400.55, 500.8].map((frame, i) => makeMediaClip("mic", frame / fps, frame / fps + 1, i));
      const sources = new Map([["mic", source({ hasVideo: false, rate: undefined, duration: 60, audioChannels: 1, timecode: timeReferenceStart(samples, 48_000, rate) })]]);
      const xml = toFcpxml(project, tl, sources);
      const starts = (tag: string) => [...xml.matchAll(new RegExp(`<${tag} [^>]* start="([^"]+)"`, "g"))].map(m => time(m[1]!));
      type Range = { start_time: { value: number } };
      const otio = toOtio(project, tl, { sources }) as { tracks: { children: Array<{ kind: string; children: Array<{ source_range: Range; media_references: { DEFAULT_MEDIA: { available_range: Range } } }> }> } };
      const frames = [10, 200, 301, 401, 501];
      expect({
        finalCut: starts("asset-clip").map(start => Math.round((start - starts("asset")[0]!) * rate.num / rate.den * 1000) / 1000),
        premiere: [...toPremiereXml(project, tl, sources).matchAll(/<in>(\d+)<\/in>/g)].map(m => Number(m[1])),
        otio: otio.tracks.children.find(track => track.kind === "Audio")!.children
          .map(clip => clip.source_range.start_time.value - clip.media_references.DEFAULT_MEDIA.available_range.start_time.value),
      }, `${samples} at ${fps} fps`).toEqual({ finalCut: frames, premiere: frames, otio: frames });
    }
  });

  it("turns off a hidden picture track and a muted sound track, and keeps a hidden picture's sound on", () => {
    const project = project30();
    const tl: Timeline = { ...emptyTimeline(project.id), version: "v1" };
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "main" })];
    const hidden = { ...makeTrack("video", "Hidden", "v2"), hidden: true, clips: [makeMediaClip("cam", 20, 24, 2, { id: "hid" })] };
    const muted = { ...makeTrack("audio", "Muted", "a2"), muted: true, clips: [makeMediaClip("cam", 40, 44, 2, { id: "mut" })] };
    tl.tracks.splice(1, 0, hidden);
    tl.tracks.push(muted);
    type OtioTrack = { name: string; kind: string; enabled: boolean };
    const otio = toOtio(project, tl, { sources: new Map([["cam", source()]]) }) as { tracks: { children: OtioTrack[] } };
    const state = Object.fromEntries(otio.tracks.children.map(t => [`${t.kind} ${t.name}`, t.enabled]));
    expect(state).toMatchObject({ "Video V1": true, "Video Hidden": false, "Audio V1 sound": true, "Audio Hidden sound": true });
    expect(state["Audio Muted"]).toBe(false);
  });

  it("marks only the captions the editor sees, leaving out hidden caption tracks and disabled captions", () => {
    const project = project30();
    const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 2 }]);
    const shown = makeTrack("caption", "Captions", "cap");
    shown.clips = [
      { id: "vis", kind: "caption", enabled: true, timelineIn: 0.4, timelineOut: 0.8, text: "Visible" },
      { id: "off", kind: "caption", enabled: false, timelineIn: 1, timelineOut: 1.5, text: "Disabled" },
    ];
    const hiddenCaptions = { ...makeTrack("caption", "Hidden Captions", "cap2"), hidden: true };
    hiddenCaptions.clips = [{ id: "hid", kind: "caption", enabled: true, timelineIn: 0.2, timelineOut: 0.6, text: "Hidden" }];
    tl.tracks.push(shown, hiddenCaptions);
    tl.markers = [{ id: "note", time: 1.8, kind: "note", text: "Editor note", resolved: false }];
    const otio = toOtio(project, tl, { sources: new Map([["cam", source()]]) }) as { tracks: { markers: Array<{ name: string }> } };
    expect(otio.tracks.markers.map(m => m.name)).toEqual(["Editor note", "Visible"]);
  });
});

describe("shots that meet halfway between two frames", () => {
  const rate = { num: 25, den: 1 };
  const project = createProject("Interview", { fps: 25 });
  project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 90, fps: 25, hasAudio: true });
  const sources = new Map([["cam", source({ rate, duration: 90 })]]);

  it("keeps every shot, end to end, in all three files", () => {
    // Five cuts on whole frames, then a card of two and a half seconds in front. Every join is now on half a frame, and
    // the ripples left some with the two sides a hair apart: one shot ends at 38.14, the next starts at 38.13999999999999.
    const cuts = [[70.2, 71.4], [55.64, 56.88], [38.12, 39.04], [21.52, 22.76], [9.36, 10.6]] as const;
    const cut = applyOps(timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 90 }]),
      cuts.map(([start, end]) => ({ op: "rippleDelete" as const, start, end })));
    const tl = applyOps(cut, [{ op: "rippleInsertGap", at: 0, duration: 2.5 }]);
    const joins = [63, 297, 570, 954, 1369, 1702, 2167];
    const shots = joins.slice(1).map((end, i) => [joins[i]!, end]);

    const storyline = [...toFcpxml(project, tl, sources).matchAll(/<(gap|asset-clip) [^>]*offset="([^"]+)"[^>]*duration="([^"]+)"/g)]
      .map(([, what, offset, duration]) => [what, Math.round(time(offset!) * 25), Math.round((time(offset!) + time(duration!)) * 25)]);
    expect(storyline).toEqual([["gap", 0, 63], ...shots.map(shot => ["asset-clip", ...shot])]);

    const premiere = [...toPremiereXml(project, tl, sources).matchAll(/<clipitem [\s\S]*?<start>(\d+)<\/start><end>(\d+)<\/end>[\s\S]*?<\/clipitem>/g)];
    expect(premiere.filter(([item]) => !item.includes("<sourcetrack>")).map(([, start, end]) => [Number(start), Number(end)])).toEqual(shots);

    const otio = toOtio(project, tl, { sources }) as { tracks: { children: Array<{ children: Array<{ source_range: { duration: { value: number } } }> }> } };
    expect(otio.tracks.children[0]!.children.map(item => item.source_range.duration.value)).toEqual([63, ...shots.map(([start, end]) => end! - start!)]);
  });

  it("keeps a shot that starts a hair before the last one ends", () => {
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 38.14, 0), makeMediaClip("cam", 40, 50, 38.1399995)];
    const xml = toFcpxml(project, tl, sources);
    expect(xml.match(/<asset-clip /g)).toHaveLength(2);
    expect(xml).not.toContain("<gap ");
  });

  it("carries a transition on such a join, and doesn't list it as lost", () => {
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 38.14, 0), makeMediaClip("cam", 40, 50, 38.13999999999999, { transitionIn: { type: "dip", duration: 1, direction: "left" } })];
    expect(toFcpxml(project, tl, sources)).toContain("<transition ");
    expect(handoffLosses(project, tl).filter(l => l.what.includes("straight cut"))).toEqual([]);
  });
});

describe("a hold near the end of its recording", () => {
  const project = createProject("Interview", { fps: 30 });
  project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 20, fps: 30, hasAudio: true });
  const sources = new Map([["cam", source({ rate: { num: 30, den: 1 }, duration: 20 })]]);

  /** Each picture in each file: its first frame on the timeline, where in the recording it starts, and its length, in the timeline's frames. */
  const placed = (tl: Timeline, made = project, from = sources) => {
    const footageFps = made.media[0]!.fps!, count = (seconds: number) => Math.round(seconds * 30 * 100) / 100;
    const otio = toOtio(made, tl, { sources: from }) as { tracks: { children: Array<{ children: Array<{ OTIO_SCHEMA: string; source_range: Record<"start_time" | "duration", { value: number }> }> }> } };
    let at = 0;
    return {
      finalCut: [...toFcpxml(made, tl, from).matchAll(/<asset-clip [^>]*offset="([^"]+)" name="[^"]*"(?: start="([^"]+)")? duration="([^"]+)"/g)].map(m => m.slice(1).map(v => count(time(v ?? "0s")))),
      premiere: [...toPremiereXml(made, tl, from).matchAll(/<start>(\d+)<\/start><end>\d+<\/end><in>(\d+)<\/in><out>(\d+)<\/out>/g)].slice(0, tl.tracks[0]!.clips.length)
        .map(m => m.slice(1).map(Number)).map(([start, first, last]) => [start, count(first! / footageFps), count((last! - first!) / footageFps)]),
      otio: otio.tracks.children[0]!.children.filter(item => item.OTIO_SCHEMA !== "Transition.1").flatMap(item => {
        const range = [at, item.source_range.start_time.value, item.source_range.duration.value];
        at += range[2]!;
        return item.OTIO_SCHEMA === "Gap.1" ? [] : [range];
      }),
    };
  };
  const inEveryFile = (pictures: number[][]) => ({ finalCut: pictures, premiere: pictures, otio: pictures });

  it("starts on the held frame and stops where the recording does, and the Read me says so", () => {
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", 5, 8, 0, { freezeFrame: true }),
      makeMediaClip("cam", 19.5, 24.5, 3, { freezeFrame: true, transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }),
      makeMediaClip("cam", 10, 12, 8, { label: "Next", transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }),
    ];
    expect(placed(tl)).toEqual(inEveryFile([[0, 150, 90], [90, 585, 15], [240, 300, 60]]));
    expect(toFcpxml(project, tl, sources).match(/<transition /g)).toHaveLength(1);
    expect(handoffLosses(project, tl, sources)).toEqual([
      { at: 0, what: "Freeze frame on “cam.mov” (included as a still in Premiere XML)" },
      { at: 3, what: "Freeze frame on “cam.mov” (included as a still in Premiere XML; in the others it stops where its footage ends, and leaves a gap)" },
      { at: 8, what: "Dissolve into “Next” (a straight cut in Resolve and Final Cut, where a gap comes before it)" },
    ]);
  });

  it("starts a hold that rounding makes a frame too long that much sooner, and leaves no gap", () => {
    // The last 15.3 frames of the recording, held between frames 90.3 and 105.6: 16 whole frames.
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", 5, 8.01, 0),
      makeMediaClip("cam", 584.7 / 30, 20, 3.01, { freezeFrame: true }),
      makeMediaClip("cam", 10, 12, 3.52, { transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }),
    ];
    expect(placed(tl)).toEqual(inEveryFile([[0, 150, 90], [90, 584, 16], [106, 300, 60]]));
    expect(toFcpxml(project, tl, sources)).toContain("<transition ");
    expect(handoffLosses(project, tl, sources)).toEqual([{ at: 3.01, what: "Freeze frame on “cam.mov” (included as a still in Premiere XML)" }]);
    // The recording's first frame has nothing before it to start sooner on, so that hold stops where the recording does.
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 601 / 30, 0, { freezeFrame: true })];
    expect(placed(tl)).toEqual(inEveryFile([[0, 0, 600]]));
  });

  it("reads no further than the end of a recording at twice the timeline's rate, however short the hold", () => {
    const fast = { ...project, media: [{ ...project.media[0]!, fps: 60 }] };
    const from60 = new Map([["cam", source({ rate: { num: 60, den: 1 }, duration: 20 })]]);
    const tl = emptyTimeline(project.id);
    const last = 1199 / 60;
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", last, last + 5, 0, { freezeFrame: true }),
      makeMediaClip("cam", last, last + 1 / 30, 6, { freezeFrame: true }),
    ];
    // One frame of the timeline is two of the recording, so each starts on the last but one: 599 of the timeline's.
    expect(placed(tl, fast, from60)).toEqual(inEveryFile([[0, 599, 1], [180, 599, 1]]));
    expect(handoffLosses(fast, tl, from60).map(l => l.what)).toEqual([
      "Freeze frame on “cam.mov” (included as a still in Premiere XML; in the others it stops where its footage ends, and leaves a gap)",
      "Freeze frame on “cam.mov” (included as a still in Premiere XML)"]);
  });

  it("leaves a transition into it no longer than the hold has room for, and says when that is none", () => {
    const into = (heldFrame: number) => {
      const tl = emptyTimeline(project.id);
      tl.tracks[0]!.clips = [
        makeMediaClip("cam", 5, 8, 0),
        makeMediaClip("cam", heldFrame / 30, heldFrame / 30 + 5, 3, { freezeFrame: true, transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }),
      ];
      const otio = toOtio(project, tl, { sources }) as { tracks: { children: Array<{ children: Array<{ OTIO_SCHEMA: string; in_offset: { value: number }; out_offset: { value: number } }> }> } };
      return {
        finalCut: [...toFcpxml(project, tl, sources).matchAll(/<transition [^>]*offset="([^"]+)" duration="([^"]+)"/g)].map(m => m.slice(1).map(v => Math.round(time(v) * 30))),
        otio: otio.tracks.children[0]!.children.filter(item => item.OTIO_SCHEMA === "Transition.1").map(item => [item.in_offset.value, item.out_offset.value]),
        lost: handoffLosses(project, tl, sources).map(l => l.what).filter(what => what.startsWith("Dissolve")),
      };
    };
    // Five frames of the recording are left, then only the held one.
    expect(into(595)).toEqual({ finalCut: [[86, 8]], otio: [[7, 5]], lost: [] });
    expect(into(599)).toEqual({ finalCut: [], otio: [[7, 1]], lost: ["Dissolve into “cam.mov” (a straight cut in Resolve and Final Cut, where it lasts a single frame)"] });
  });

  it("starts a fade-out when Scarlet does, or not at all when the hold stops before that", () => {
    /** The fade's keys, as [frames into the hold, percent]. The hold lasts 90 frames and fades out over its last 30. */
    const fade = (heldFrame: number) => {
      const tl = emptyTimeline(project.id);
      tl.tracks[0]!.clips = [makeMediaClip("cam", heldFrame / 30, heldFrame / 30 + 3, 0, { freezeFrame: true, videoFadeOut: 1 })];
      return {
        finalCut: [...toFcpxml(project, tl, sources).matchAll(/<keyframe time="([^"]+)" value="([^"]+)"/g)].map(([, at, value]) => [Math.round(time(at!) * 30) - heldFrame, Number(value) * 100]),
        premiere: [...toPremiereXml(project, tl, sources).matchAll(/<when>(\d+)<\/when><value>([^<]+)<\/value>/g)].map(([, at, value]) => [Number(at) - heldFrame, Number(value)]),
      };
    };
    expect(fade(510)).toEqual({ finalCut: [[60, 100], [90, 0]], premiere: [[0, 100], [60, 100], [90, 0]] });
    // Then with 75 frames of the recording left, and with six.
    expect(fade(525)).toEqual({ finalCut: [[60, 100], [75, 0]], premiere: [[0, 100], [60, 100], [75, 0]] });
    expect(fade(594)).toEqual({ finalCut: [], premiere: [] });
  });

  it("keeps a shot that plays to the recording's end inside it too, however its two ends round", () => {
    const only = (clip: MediaClip) => ({ ...emptyTimeline(project.id), tracks: [{ ...makeTrack("video", "V1"), clips: [clip] }] });
    // From frame 330.51 of 600, over 269.49 frames: rounded each on its own, 331 and 270.
    const last = only(makeMediaClip("cam", 11.017, 20, 0.01));
    expect(placed(last)).toEqual(inEveryFile([[0, 330, 270]]));
    const timecode = { frames: 108_000, rate: { num: 30, den: 1 }, dropFrame: false };
    expect(placed(last, project, new Map([["cam", source({ rate: { num: 30, den: 1 }, duration: 20, timecode })]])))
      .toMatchObject({ finalCut: [[0, 108_330, 270]], otio: [[0, 108_330, 270]] });

    // At another rate it starts on a whole frame of the recording in Final Cut: here frame 264 of 480, not 265.
    const film = { ...project, media: [{ ...project.media[0]!, fps: 24 }] };
    expect(placed(only(makeMediaClip("cam", 265 / 24, 20, 0.01)), film, new Map([["cam", source({ rate: { num: 24, den: 1 }, duration: 20 })]])))
      .toMatchObject({ finalCut: [[0, 330, 269]], otio: [[0, 331, 269]] });

    // Nothing comes before the first frame. A speed ramp lasts longer than the footage it plays, and a file of unknown length has no end.
    const longer = { ...project, media: [{ ...project.media[0]!, duration: 20.01 }] };
    expect(placed(only(makeMediaClip("cam", 0, 20.01, 0.01)), longer, new Map([["cam", source({ rate: { num: 30, den: 1 }, duration: 20.01 })]])))
      .toMatchObject({ finalCut: [[0, 0, 601]], otio: [[0, 0, 601]] });
    expect(placed(only(makeMediaClip("cam", 15, 20, 0, { speedKeyframes: [{ time: 0, speed: 0.5, ease: "linear" }] }))))
      .toMatchObject({ finalCut: [[0, 450, 300]], otio: [[0, 450, 300]] });
    const unknown = { ...project, media: [{ ...project.media[0]!, duration: undefined }] };
    expect(placed(last, unknown, new Map([["cam", source({ rate: { num: 30, den: 1 }, duration: 0 })]])))
      .toMatchObject({ finalCut: [[0, 331, 270]], otio: [[0, 331, 270]] });

    // One that ends a frame past the recording starts that much sooner too, as a hold does. One that really outlasts it
    // starts where Scarlet starts it: only its end has nothing to play.
    expect(placed(only(makeMediaClip("cam", 15, 601 / 30, 0)))).toEqual(inEveryFile([[0, 449, 151]]));
    expect(placed(only(makeMediaClip("cam", 15, 20.3, 0)))).toMatchObject({ finalCut: [[0, 450, 159]], otio: [[0, 450, 159]] });
  });
});

describe("what doesn't carry over", () => {
  it("names the track heard in the edit in both the export summary and the saved Read me", () => {
    const project = project30();
    const cam = project.media[0]!;
    cam.audioStreams = [{ index: 0 }, { index: 1 }];
    cam.audioTrack = 1;
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 5, 0), makeMediaClip("cam", 6, 10, 5, { volume: 0, audioTrack: 0 })];
    const sources = new Map([["cam", source({ audioStreams: 2 })]]);
    const losses = handoffLosses(project, tl, sources);
    expect(handoffLosses(project, tl)).toEqual(losses);
    const text = handoffReadMe({ projectName: project.name, timelineFiles: { fcpxml: "Interview.fcpxml", otio: "Interview.otio", premiere: "Interview Premiere.xml" },
      captionFiles: [], losses, warnings: [] });
    expect(text).toContain("“cam.mov” has 2 audio tracks. Scarlet uses Track 2.");
    // Only the probe knows the count on an older recording. The clip overrides the file's selection.
    delete cam.audioStreams;
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 5, 0, { audioTrack: 0 })];
    expect(handoffLosses(project, tl, sources)[0]?.what).toContain("Scarlet uses Track 1.");
    expect(handoffLosses(project, tl)).toEqual([]);
  });

  it("asks the editor to check the tracks after import when a file is mixed or its clips use different tracks", () => {
    const project = project30();
    project.media[0]!.audioStreams = [{ index: 0 }, { index: 1 }];
    const tl = emptyTimeline(project.id);
    const reminder = [{ what: "“cam.mov” has 2 audio tracks. Check which tracks are on after import." }];
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 5, 0, { audioTrack: "all" })];
    expect(handoffLosses(project, tl)).toEqual(reminder);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 5, 0), makeMediaClip("cam", 6, 10, 5, { audioTrack: 1 })];
    expect(handoffLosses(project, tl)).toEqual(reminder);
    expect(handoffLosses(project, tl, new Map([["cam", source({ audioStreams: 1 })]]))).toEqual([]);
  });

  it("lists effects, rounded corners, eased moves and caption styling, in timeline order", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 5, 0, { label: "Intro", effects: [{ type: "lut", params: {}, enabled: true }] }),
      makeMediaClip("cam", 5, 9, 5, { transform: { x: 0, y: 0, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.1 } }),
    ];
    const captions = makeTrack("caption", "Captions");
    captions.clips = [{ id: "c", kind: "caption", enabled: true, timelineIn: 1, timelineOut: 2, text: "Hi", style: { uppercase: true } }];
    tl.tracks.push(captions);
    const losses = handoffLosses(project, tl);
    expect(losses.map(l => l.what)).toEqual([
      "How the captions look, and their word highlighting: the SubRip files carry plain text",
      "LUT on “Intro”",
      "Rounded corners on “cam.mov”",
    ]);
    const readMe = handoffReadMe({ projectName: "Interview", timelineFiles: { fcpxml: "Interview.fcpxml", otio: "Interview.otio", premiere: "Interview Premiere.xml" },
      captionFiles: ["Captions.srt"], losses, warnings: [] });
    expect(readMe).toContain("File > Import > Timeline…, then choose Interview.fcpxml.");
    expect(readMe).toContain("0:05  Rounded corners on “cam.mov”");
  });

  it("says which transitions the files leave a straight cut or change", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    const main = tl.tracks.find(t => t.kind === "video")!;
    main.clips = [
      makeMediaClip("cam", 0, 5, 0),
      makeMediaClip("cam", 10, 14, 5, { label: "White", transitionIn: { type: "dip", duration: 1, direction: "left", color: "#ffffff" } }),
      // After a gap nothing ends at its join: Scarlet plays a straight cut there too, so nothing is lost.
      makeMediaClip("cam", 20, 24, 12, { label: "Alone", transitionIn: { type: "dissolve", duration: 1, direction: "left" } }),
    ];
    const upper = { ...main, id: "v2", name: "V2", clips: [
      makeMediaClip("cam", 30, 32, 1, { label: "Over A" }),
      makeMediaClip("cam", 40, 42, 3, { label: "Over B", transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }),
    ] };
    tl.tracks.splice(tl.tracks.indexOf(main) + 1, 0, upper);
    expect(handoffLosses(project, tl)).toEqual([
      { what: "Premiere XML uses cuts. In OTIO, transitions become dissolves." },
      { at: 3, what: "Dissolve into “Over B” (a straight cut in Resolve and Final Cut, which take transitions on the main video track only)" },
      { at: 5, what: "The #ffffff of the dip into “White” (it dips through the app's own colour)" },
    ]);
    // What the list says is what the Final Cut file does: one transition, on the main track.
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    expect(xml.match(/<transition /g)).toHaveLength(1);
  });

  it("says when a shot is too short for the transition into it or out of it", () => {
    const project = createProject("Interview", { fps: 30 });
    project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30, hasAudio: true });
    const around = (length: number) => {
      const tl = emptyTimeline(project.id), transitionIn = { type: "dissolve", duration: 0.5, direction: "left" } as const;
      tl.tracks[0]!.clips = [
        makeMediaClip("cam", 0, 5, 0),
        makeMediaClip("cam", 10, 10 + length, 5, { label: "Flash", transitionIn }),
        makeMediaClip("cam", 20, 25, 5 + length, { label: "Next", transitionIn }),
      ];
      const xml = toFcpxml(project, tl, new Map([["cam", source({ rate: { num: 30, den: 1 } })]]));
      return { written: xml.match(/<transition /g)?.length ?? 0, lost: handoffLosses(project, tl).map(l => l.what) };
    };
    expect(around(2 / 30)).toEqual({ written: 2, lost: [] });
    expect(around(1 / 30)).toEqual({ written: 0, lost: [
      "Dissolve into “Flash” (a straight cut in Resolve and Final Cut, where it lasts a single frame)",
      "Dissolve into “Next” (a straight cut in Resolve and Final Cut, where the shot before it lasts a single frame)",
    ] });
    // A shot with no whole frame isn't in the Final Cut file, so the next one dissolves from the one before it.
    expect(around(0.01)).toEqual({ written: 1, lost: [] });
  });

  it("carries standard transitions natively and reports fallbacks for stylized ones", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 5, 0),
      makeMediaClip("cam", 10, 14, 5, { label: "Answer", transitionIn: { type: "dissolve", duration: 1, direction: "left" } }),
      makeMediaClip("cam", 20, 24, 9, { transitionIn: { type: "push", duration: 0.5, direction: "left" } }),
      makeMediaClip("cam", 30, 34, 13, { label: "Punch", transitionIn: { type: "whip", duration: 0.35, direction: "left" } }),
      makeMediaClip("cam", 40, 44, 17, { transitionIn: { type: "pack", duration: 0.6, direction: "left", packId: "txp_1", packName: "Ink sweep", packMode: "alpha" } }),
    ];
    expect(handoffLosses(project, tl)).toEqual([
      { what: "Which way a push, slide or wipe moves: set it on the join" },
      { what: "Premiere XML uses cuts. In OTIO, transitions become dissolves." },
      { at: 13, what: "Whip pan into “Punch” (exported as Slide)" },
      { at: 17, what: "Ink sweep into “cam.mov” (exported as Cross Dissolve; its video file is in the Media folder)" },
    ]);
    // A video of dissolves alone loses nothing.
    const dissolves = emptyTimeline(project.id);
    dissolves.tracks[0]!.clips = tl.tracks[0]!.clips.slice(0, 2);
    expect(handoffLosses(project, dissolves)).toEqual([]);

    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    expect(xml).toContain('name="Cross Dissolve" uid="FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265"');
    expect(xml).toContain('name="Slide" uid=".../Transitions.localized/Movements.localized/Slide.localized/Slide.motn"');
    expect(xml).toContain('<transition name="Dissolve"');
    expect(xml).toContain('<transition name="Push"');
    expect(xml).toContain('<transition name="Whip pan"');
    expect(xml).toContain('<transition name="Ink sweep"');

    const otio = toOtio(project, tl, { sources: new Map([["cam", source()]]) });
    const vTrack = otio.tracks.children[0]!;
    const txItems = vTrack.children.filter(c => c.OTIO_SCHEMA === "Transition.1");
    expect(txItems).toHaveLength(4);
    expect(txItems[0]).toMatchObject({
      OTIO_SCHEMA: "Transition.1",
      name: "Dissolve",
      transition_type: "SMPTE_Dissolve",
    });
  });
});

describe("overlapping clips on one track", () => {
  const clip = (id: string, at: number, length: number) => makeMediaClip("cam", 0, length, at, { id });
  const ids = (layers: Array<Array<{ id: string }>>) => layers.map(l => l.map(c => c.id));

  it("alternates a run of sound crossfades between two layers instead of climbing one a join", () => {
    const run = [clip("a", 0, 10), clip("b", 9, 10), clip("c", 18, 10), clip("d", 27, 10), clip("e", 40, 5)];
    expect(ids(trackLayers(run, false, true))).toEqual([["a", "c", "e"], ["b", "d"]]);
  });

  it("keeps clips that don't overlap on one layer, and draws a picture over the earlier ones it overlaps", () => {
    expect(ids(trackLayers([clip("a", 0, 5), clip("b", 5, 5), clip("c", 10, 5)], false, true))).toEqual([["a", "b", "c"]]);
    expect(ids(trackLayers([clip("a", 0, 10), clip("b", 9, 10), clip("c", 18, 10)]))).toEqual([["a"], ["b"], ["c"]]);
  });

  it("lays a chain of crossfaded sound on two lanes in Final Cut", () => {
    const project = project30();
    const tl = emptyTimeline(project.id);
    tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 40, 0)];
    tl.tracks[1]!.clips = [0, 9, 18, 27].map((at, i) => makeMediaClip("cam", at, at + 10, at, { id: `s${i}`, label: `s${i}` }));
    const xml = toFcpxml(project, tl, new Map([["cam", source()]]));
    const lanes = new Set([...xml.matchAll(/<asset-clip [^>]*lane="(-\d+)"/g)].map(m => m[1]));
    expect([...lanes].sort()).toEqual(["-1", "-2"]);
  });

  it("keeps absolute linked media paths intact when exporting OTIO with mediaRoot", () => {
    const project = project30();
    project.media[0] = { ...project.media[0]!, path: "/Volumes/Drive/Shoot/interview.mov", storage: "linked" };
    const tl = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 5 }]);
    const otio = toOtio(project, tl, { mediaRoot: "/Users/editor/Library/projects/p1/media" });
    const clip = otio.tracks.children[0]!.children[0] as { media_references?: { DEFAULT_MEDIA?: { target_url?: string } } };
    expect(clip.media_references?.DEFAULT_MEDIA?.target_url).toBe("file:///Volumes/Drive/Shoot/interview.mov");
  });
});
