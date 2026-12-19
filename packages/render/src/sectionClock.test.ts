import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, createProject, emptyTimeline, makeMediaClip, planPlaybackSegments, timelineFromKeepRanges, type Project, type Timeline } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { isStretchedPart, samplePlacement, sectionClock, soundInputs } from "./masterSound.js";
import { renderSectionSound } from "./programAudio.js";
import { renderPlaybackSegment } from "./segments.js";

describe("a playback section's own sample clock", () => {
  const camera = (fps: number, sampleRate: number) => {
    const project = createProject("Camera", { fps, sampleRate });
    project.media = ["cam", "music"].map(id => ({ id, kind: "audio", name: id, path: id + ".wav", hash: id, duration: 600, hasAudio: true }));
    return project;
  };
  /** A take with `cuts` (frames) taken out, each join crossfaded over two frames as dialogue cuts are. */
  const dialogue = (project: Project, frames: number, cuts: [from: number, to: number][]) => {
    const timeline = emptyTimeline(project.id), { fps } = project.settings, fade = 2 / fps, first = 6.8;
    let from = 0, at = 0;
    for (const [end, next] of [...cuts, [frames, frames] as [number, number]]) {
      const last = end === frames;
      timeline.tracks[1]!.clips.push(makeMediaClip("cam", first + from / fps, first + end / fps + (last ? 0 : fade), at / fps,
        { audioFadeIn: from ? fade : 0, audioFadeOut: last ? 0 : fade }));
      at += end - from;
      from = next;
    }
    return timeline;
  };
  const rates = [[29.970043789602407, 48000], [30000 / 1001, 48000], [24000 / 1001, 44100], [59.94, 48000], [24, 44100], [30, 48000]] as const;
  const sections = (project: Project, timeline: Timeline) => {
    const media = new Map(project.media.map(asset => [asset.id, asset]));
    return planPlaybackSegments(project, timeline).map(range => {
      const clock = sectionClock(timeline, range, project.settings.sampleRate, media);
      return { range, clock, sound: JSON.stringify([clock.samples, soundInputs(project, timeline, range, media, undefined, { clock })]) };
    });
  };

  it.each(rates)("keeps the sound of every section a cut only moved, at %f fps and %i Hz", (fps, rate) => {
    const project = camera(fps, rate);
    const cuts: [number, number][] = [[911, 1004], [2500, 2511], [2777, 3003]];
    const before = sections(project, dialogue(project, 9000, cuts));
    // Another cut early on: it splits the first take, fades its two halves and moves everything after it.
    const after = sections(project, dialogue(project, 9000, [[400, 523], ...cuts]));
    const known = new Set(before.map(section => section.sound));
    expect(before.length).toBeGreaterThan(30);
    expect(after.filter(section => !known.has(section.sound)).length).toBeLessThanOrEqual(3);
  });

  it.each(rates)("neither repeats nor drops a sample where sections meet, at %f fps and %i Hz", (fps, rate) => {
    const project = camera(fps, rate);
    const timeline = dialogue(project, 9000, [[911, 1004], [2500, 2511], [2777, 3003], [2960 + 91, 3207]]);
    // Butt cuts without a fade on another track, under a bed that plays through many sections.
    timeline.tracks.push({ ...timeline.tracks[1]!, id: "bed", clips: [makeMediaClip("music", 3.3, 71.123, 60.0601), makeMediaClip("music", 9.7, 40.2, 60.0601 + 67.823)] });
    const parts = sections(project, timeline);
    const near = 0.5 / rate;
    for (const [i, { range, clock }] of parts.entries()) {
      expect(Math.abs(clock.samples - (range.end - range.start) * rate)).toBeLessThan(2);
      const next = parts[i + 1];
      for (const [clip, place] of clock.clips) {
        // Every clip that plays on is read up to the sample the next section starts from.
        if (next && clipEnd(clip) > range.end + near) expect(clock.samples - place.origin).toBe(-next.clock.clips.get(clip)!.origin);
        const follows = [...clock.clips].find(([other]) => other !== clip && Math.abs(other.timelineIn - clipEnd(clip)) <= near);
        if (follows) expect(place.limit).toBe(follows[1].origin);
      }
    }
  });

  it.each(rates)("takes a faster take for a part only where an edge of what is mixed divides it, at %f fps and %i Hz", (fps, rate) => {
    const project = camera(fps, rate), media = new Map(project.media.map(asset => [asset.id, asset]));
    const timeline = emptyTimeline(project.id), near = 0.5 / rate;
    // The compressor on the whole mix hears the takes before a section too.
    timeline.audioEffects = [{ type: "compressor", params: {}, enabled: true }];
    for (let i = 0, at = 0; at < 9000; i++) {
      const frames = i % 9 === 8 ? 700 : 7 + i % 5 * 2, speed = i % 3 ? 1.5 : 1, from = 1.37 + i * 2.113;
      timeline.tracks[1]!.clips.push(makeMediaClip("cam", from, from + frames / fps * speed, at / fps, { speed }));
      at += frames;
    }
    let shorter = 0, before = 0, divided = 0;
    for (const range of planPlaybackSegments(project, timeline)) {
      const clock = sectionClock(timeline, range, rate, media);
      for (const [clip, place] of clock.clips) {
        const heard = samplePlacement(clip, range, rate, clock);
        if (clip.kind !== "media" || clip.speed === 1 || !heard) continue;
        // One that only sounds around the section is whole with the lead-in, unless that starts in the middle of it.
        const own = clipEnd(clip) > range.start + near && clip.timelineIn < range.end - near;
        const start = own ? range.start : range.start - clock.before / rate, end = own ? range.end : range.end + clock.after / rate;
        if (!own && (Math.abs(clip.timelineIn - start) < 2 / rate || Math.abs(clipEnd(clip) - end) < 2 / rate)) continue;
        const part = clip.timelineIn < start - near || clipEnd(clip) > end + near;
        expect(isStretchedPart(clip, heard, range, rate, clock)).toBe(part);
        if (part) divided++;
        else if (place.limit - place.origin < place.length) own ? shorter++ : before++;
      }
    }
    expect(divided).toBeGreaterThan(0);
    // At 24 fps a frame isn't a whole number of samples. A whole take can get one less than its length, also in the sound before the section.
    if (fps === 24) expect(Math.min(shorter, before)).toBeGreaterThan(0);
  });

  it("hands out finished sections again after a cut moved them by a length that isn't whole samples", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-moved-sections-"));
    try {
      const fps = 30000 / 1001, cache = path.join(dir, "segments"), output = path.join(dir, "section.mp4");
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001:duration=16", "-f", "lavfi", "-i", "sine=frequency=440:duration=16",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(dir, "source.mp4")]);
      const project = createProject("Moved sections", { width: 160, height: 90, fps });
      project.media.push({ id: "camera", kind: "video", name: "Camera", path: "source.mp4", hash: "moved", hasAudio: true, hasAlpha: false, duration: 16, fps, width: 160, height: 90 });
      const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 450 / fps }]);
      const cut = applyOps(timeline, [{ op: "rippleDelete", start: 20 / fps, end: 31 / fps }]);
      const play = (edit: Timeline, range: { start: number; end: number }) =>
        renderPlaybackSegment(project, edit, range, cache, output, { mediaRoot: dir, height: 90, hwaccel: "none" });
      const played = planPlaybackSegments(project, timeline);
      for (const range of played) await play(timeline, range);
      const moved = planPlaybackSegments(project, cut).filter(({ start, end }) =>
        played.some(range => Math.abs(range.start - 11 / fps - start) < 1e-6 && Math.abs(range.end - 11 / fps - end) < 1e-6));
      expect(moved.length).toBeGreaterThan(1);
      const started = spawnStats.ffmpeg;
      for (const range of moved) await play(cut, range);
      expect(spawnStats.ffmpeg).toBe(started);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("mixes a section again for a fade it hears, and not for one it doesn't", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-section-fades-"));
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=20", path.join(dir, "cam.wav")]);
      const project = camera(30, 48000);
      const edit = (audioFadeIn: number) => {
        const timeline = emptyTimeline(project.id);
        timeline.tracks[1]!.clips = [makeMediaClip("cam", 0, 20, 0, { audioFadeIn })];
        return timeline;
      };
      const ranges = planPlaybackSegments(project, edit(0));
      const sound = (fade: number, range: { start: number; end: number }) => renderSectionSound(project, edit(fade), range, dir, { mediaRoot: dir });
      expect(ranges.length).toBeGreaterThan(2);
      expect(await sound(0.4, ranges[0]!)).not.toBe(await sound(0.2, ranges[0]!));
      expect(await sound(0.4, ranges.at(-1)!)).toBe(await sound(0.2, ranges.at(-1)!));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("plays a take's own samples through every section, with or without fades at its far ends", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-section-clock-"));
    try {
      const rate = 48000, source = path.join(dir, "noise.wav"), pcm = ["-map", "0:a:0", "-f", "s16le", "-ac", "1", "-"];
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `anoisesrc=r=${rate}:d=20:seed=7`, "-ac", "1", "-c:a", "pcm_s16le", source]);
      const project = createProject("Noise", { fps: 30000 / 1001, sampleRate: rate, audioChannels: 1 });
      project.media = [{ id: "noise", kind: "audio", name: "Noise", path: source, hash: "noise", duration: 20, hasAudio: true }];
      const recording = (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", source, ...pcm])).stdout;
      const play = async (name: string, fade: number, limiter: boolean) => {
        const cache = path.join(dir, name), timeline = emptyTimeline(project.id);
        await fs.mkdir(cache);
        // The take starts between two samples, after a pause that isn't a whole number of samples either.
        timeline.tracks[1]!.clips = [makeMediaClip("noise", 1.2345678, 19.5, 7 * 1001 / 30000, { audioFadeIn: fade, audioFadeOut: fade })];
        if (limiter) timeline.audioEffects = [{ type: "limiter", params: { limitDb: 0 }, enabled: true }];
        const parts: Buffer[] = [];
        for (const range of planPlaybackSegments(project, timeline))
          parts.push((await runCapture(resolveFfmpeg(), ["-v", "error", "-i", await renderSectionSound(project, timeline, range, cache, { mediaRoot: dir }), ...pcm])).stdout);
        expect(parts.length).toBeGreaterThan(3);
        return Buffer.concat(parts);
      };
      const faded = await play("faded", 0.2, false), plain = await play("plain", 0, false);
      const lead = 2 * Math.round(7 * 1001 / 30000 * rate), first = 2 * Math.round(1.2345678 * rate), fade = 2 * Math.ceil(0.2 * rate);
      // The video ends on a frame, a little before the take does.
      const take = recording.subarray(first, first + plain.length - lead);
      expect(take.length).toBeGreaterThan(2 * 18.2 * rate);
      expect(plain.subarray(lead).equals(take)).toBe(true);
      expect(faded.length).toBe(plain.length);
      expect(faded.subarray(lead + fade, lead + take.length - fade).equals(take.subarray(fade, take.length - fade))).toBe(true);
      expect(faded.equals(plain)).toBe(false);
      // Effects on the whole mix hear past the section on both sides. Every one of its samples must still come out.
      const limited = await play("limited", 0, true);
      expect(limited.length).toBe(plain.length);
      let silent = 0;
      for (let i = lead; i < lead + take.length; i += 2) if (Math.abs(limited.readInt16LE(i) - plain.readInt16LE(i)) > 4000) silent++;
      expect(silent).toBe(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
