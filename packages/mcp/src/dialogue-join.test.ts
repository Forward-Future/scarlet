import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type AudioTrackSelection, type MediaAsset, type TimeRange } from "@scarlet/timeline";
import { AIR_AFTER_SPEECH, AIR_BEFORE_SPEECH, checkDialogueJoin, checkResumeQuote, clipEdgeSound, edgeOnFrame, quietFrameNote, soundBesideEdge, splitLeave, joinAudio, joinEvidence, padEdge, pauseCutRange, wordCutRange, type JoinPage } from "./dialogue-join.js";

// The stock guide states the pace a join leaves, and a pass that reads it sends that pace with its cuts. When the
// default moved to 0.20 s and 0.05 s the guide still said 0.15 s and 0.1 s, the wait before the voice the change took out.
it("states the engine's default pace in the stock dialogue guide", () => {
  const guide = readFileSync(new URL("../../../skills/dialogue-pass/SKILL.md", import.meta.url), "utf8");
  expect(guide).toContain(`roughly ${AIR_AFTER_SPEECH} s after the last word dies away and ${AIR_BEFORE_SPEECH} s before the next`);
});

const words = [
  { start: 1, end: 1.38, text: "finish" }, { start: 1.8, end: 2.2, text: "first" },
  { start: 3.4, end: 3.86, text: "next" },
];
const voice = [{ start: .98, end: 1.44 }, { start: 1.8, end: 2.26 }, { start: 3.4, end: 3.94 }];
const levels = Array.from({ length: 250 }, (_, i) => voice.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
const page: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(words, {
  from: 0, to: 5, peaks: levels, rms: levels, speechActivity: voice,
}) };
function fixture() {
  const p = createProject("Retake", { fps: 30 });
  const asset = { id: "mic", kind: "audio", name: "Mic", path: "mic.wav", hasAudio: true } satisfies MediaAsset;
  p.media = [asset, { ...asset, id: "guest" }];
  const tl = emptyTimeline(p.id);
  tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0)];
  return { p, tl };
}

describe("native retake boundaries", () => {
  it("moves an edge in running speech onto the trough the recording shows between the words, wherever their timings say", () => {
    // “this game let me throw them”, said in one breath, then a pause and “next”. The transcript ends “game” at 1.56 s,
    // but the level between “game” and “let” falls at 1.49–1.52 s.
    const said = [{ start: 1, end: 1.3, text: "this" }, { start: 1.3, end: 1.56, text: "game" }, { start: 1.56, end: 1.7, text: "let" },
      { start: 1.7, end: 1.8, text: "me" }, { start: 1.8, end: 2.1, text: "throw" }, { start: 2.1, end: 2.4, text: "them" }, { start: 3.6, end: 3.9, text: "next" }];
    const talk = [{ start: 1, end: 2.4 }, { start: 3.6, end: 3.9 }];
    const at = (trough: number): JoinPage => {
      const rms = Array.from({ length: 500 }, (_, i) => i >= 149 && i <= 151 ? trough : talk.some(v => v.start <= i/100 && i/100 < v.end) ? .12 : .001);
      return { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    };
    const { p, tl } = fixture();
    // Cutting “let me throw them” and the pause, from just inside “let”.
    const placed = checkDialogueJoin(tl, p, { start: 1.57, end: 3.5 }, [at(.003)]);
    expect(placed).toMatchObject({ status: "snapped", start: 1.5, end: 3.5 });
    expect(placed.reason).toContain("start moved 0.07 s earlier onto the trough between the words in the recording (-50 dBFS");
    // A low point at -45 dBFS, 27 dB under the words either side, takes an edge within 50 ms of it (2026-11-16). One
    // further off is told of, not taken: the stop before a final “s” reads the same.
    expect(checkDialogueJoin(tl, p, { start: 1.54, end: 3.5 }, [at(.0056)])).toMatchObject({ status: "snapped", start: 1.5 });
    const told = checkDialogueJoin(tl, p, { start: 1.57, end: 3.5 }, [at(.0056)]);
    expect(told).toMatchObject({ status: "review", start: 1.57, inSound: ["start"] });
    expect(told.reason).toContain("The nearest quiet or low point is 0.05 s earlier at 1.515 s (-45 dBFS), with no word between");
    // Given there, the edge is on it.
    expect(checkDialogueJoin(tl, p, { start: 1.515, end: 3.5 }, [at(.0056)])).toMatchObject({ status: "snapped" });
    // A trough no lower than a sibilant's hiss is nowhere to cut. The check says where the sound parts either way,
    // and which words moving there keeps or takes out.
    const held = checkDialogueJoin(tl, p, { start: 1.57, end: 3.5 }, [at(.008)]);
    expect(held).toMatchObject({ status: "review", inSound: ["start"] });
    expect(held.reason).toBe("The start is in sound at -18 dBFS. The nearest quiet or low point is 0.58 s earlier at 0.995 s (-60 dBFS), " +
      "also removes “this” / “game”. Give the edge there, or name the words to remove.");
    // The trough is where the sound parts, not a licence to change which words go: an edge asked for after “let”
    // (1.7 s) has that trough a fifth of a second back, across the whole word, and stays where it was asked.
    expect(checkDialogueJoin(tl, p, { start: 1.7, end: 3.5 }, [at(.003)])).toMatchObject({ status: "review", start: 1.7 });
    // A word reference searches near where the transcript parts the words first. That window reaches only a little way
    // into the kept “game” and sees the trough's wall; the span between the two words' sounds holds its floor, at -50
    // dBFS, and the start goes there.
    const page = at(.003);
    const cut = wordCutRange(said, 2, 5, () => page.edges);
    expect(cut.dips).toEqual(["No pause between “game” and “let”: the start is at the lowest level between them (-50 dBFS)."]);
    expect(cut.start).toBeCloseTo(1.5, 1);
    expect(cut.problems).toEqual([]);
  });
  it("leaves an edge typed at a word's end there when the only trough is the stop inside that word", () => {
    // “these complaints and all of,” said straight through, then a pause and “next”. “complaints” closes on its “t” at
    // 1.60–1.62 s, at room tone, and its “s” sounds on to 1.72 s, where “and” begins. An edge typed there went back
    // onto the closure and the cut took the “s” (2026-11-22).
    const said = [{ start: .7, end: 1, text: "these" }, { start: 1, end: 1.72, text: "complaints" }, { start: 1.74, end: 1.86, text: "and" },
      { start: 1.86, end: 2.1, text: "all" }, { start: 2.1, end: 2.4, text: "of," }, { start: 3.6, end: 3.9, text: "next" }];
    const talk = [{ start: .7, end: 2.4 }, { start: 3.6, end: 3.9 }];
    const heard = (s: number): JoinPage => {
      const rms = Array.from({ length: 500 }, (_, i) => i >= 160 && i <= 162 ? .001 : i >= 163 && i <= 172 ? s
        : talk.some(v => v.start <= i/100 && i/100 < v.end) ? .04 : .001);
      return { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    };
    const { p, tl } = fixture();
    const placed = checkDialogueJoin(tl, p, { start: 1.73, end: 3.5 }, [heard(.01)]);
    expect(placed).toMatchObject({ status: "snapped", start: 1.73, end: 3.5 });
    expect(placed.reason).toContain("start stays where the transcript parts “complaints” and “and”, said straight through: " +
      "the low point 0.13 s earlier (-60 dBFS) is inside “complaints”, which sounds on after it");
    // With nothing sounding between the stop and where the transcript ends the word, the stop is where the words
    // part, timed late: the edge goes onto it as before.
    const moved = checkDialogueJoin(tl, p, { start: 1.73, end: 3.5 }, [heard(.001)]);
    expect(moved.start).toBeLessThan(1.7);
  });
  it("starts a cut after the kept word as the scan reads it when the cut's own reading ends that word on its release", () => {
    // cracked 3, 13:47, “who works at MIT. He's basically one of the, he's basically one of the most …”: the levels of
    // 2018.90–2020.30 s as recorded, 10 ms a bucket, then a pause and “one”. The speech reading the repeat came from
    // spelled “MIT” as “am i t”, its “t” the 40 ms of the release at 2019.60 s; the “ee” of the letter sounds on to
    // 2019.88 s, where the scan ends the word. Measured from that “t”, the word read as ended and the cut started in
    // the closure before the release: the join played “MI‖ basically” (2026-12-01).
    const recorded = [-30, -29, -29, -30, -29, -29, -29, -28, -28, -28, -28, -27, -28, -27, -27, -30, -37, -44, -43, -43, -49, -47, -50, -53, -52, -48, -41, -41,
      -39, -38, -37, -35, -35, -35, -34, -34, -34, -34, -37, -34, -34, -34, -35, -35, -36, -36, -34, -33, -34, -34, -34, -35, -35, -34, -34, -35, -34, -35, -34, -35,
      -36, -40, -44, -46, -51, -54, -54, -54, -52, -56, -49, -47, -47, -46, -46, -49, -51, -53, -56, -42, -40, -39, -38, -39, -41, -43, -42, -43, -42, -43, -43, -44,
      -45, -42, -42, -41, -41, -40, -42, -42, -41, -40, -39, -38, -36, -37, -38, -41, -43, -43, -43, -43, -44, -43, -43, -43, -44, -46, -51, -49, -53, -54, -58, -61,
      -44, -35, -34, -34, -33, -33, -33, -32, -32, -29, -30, -30, -29, -31, -31, -33];
    const db = [...recorded, ...Array.from({ length: 50 }, () => -65), ...Array.from({ length: 70 }, () => -30)];
    const rms = db.map(v => 10 ** (v / 20)), from = 2018.9, to = from + db.length / 100;
    const scan = [{ start: 2018.98, end: 2019.14, text: "at" }, { start: 2019.3, end: 2019.88, text: "MIT." }, { start: 2019.88, end: 2020.1, text: "He's" },
      { start: 2020.12, end: 2020.3, text: "basically" }, { start: 2020.8, end: 2021.08, text: "one" }];
    const page = joinEvidence(scan, { from, to, peaks: rms, rms, speechActivity: [{ start: from, end: 2020.32 }, { start: 2020.8, end: to }] });
    const heard = [{ start: 2019, end: 2019.08, text: "at" }, { start: 2019.26, end: 2019.36, text: "am" }, { start: 2019.44, end: 2019.46, text: "i" },
      { start: 2019.6, end: 2019.64, text: "t" }, { start: 2019.9, end: 2020.04, text: "he's" }, { start: 2020.14, end: 2020.28, text: "basically" },
      { start: 2020.8, end: 2021.08, text: "one" }];
    const cut = wordCutRange(heard, 4, 5, () => page, undefined, { after: .06, before: .03 });
    expect(cut.start).toBeGreaterThan(2019.85);
    expect(cut.start).toBeLessThan(2019.92);
    expect(cut.retimed.join(" ")).toContain("The words the edge is measured with have the kept “MIT” at 2019.3–2019.88 s, sounding on past where “t” ends (2019.64 s)");
    // A kept word the page has stretched over the quiet after it is no reason to move: what it adds must sound.
    const stretched = joinEvidence([{ start: 2019.3, end: 2020.6, text: "MIT." }, scan[4]!], { from, to, peaks: rms, rms, speechActivity: [{ start: from, end: 2020.32 }, { start: 2020.8, end: to }] });
    const quietTail = [{ start: 2019.3, end: 2020.3, text: "MIT." }, { start: 2020.8, end: 2021.08, text: "one" }, { start: 2021.1, end: 2021.3, text: "more" }];
    expect(wordCutRange(quietTail, 1, 1, () => stretched).retimed.join(" ")).not.toContain("have the kept");
  });
  it("ends a cut after a sound no word explains when the level drops between it and the word the cut resumes with", () => {
    // cracked 3, 11:20, “… everyone is terrified at. [mm] Just got a briefing …”: the levels of 1543.20–1544.80 s as
    // recorded, moved to 1.20 s. A hum sounds 0.4 s before “Just”, at up to -35 dBFS, and the level stays under -48
    // dBFS for the 0.26 s between them. The speech detector came on with the hum, the quiet the end was padded into
    // stopped there, and the join played “ago ‖ mm. Just” (2026-12-01).
    const recorded = [-38, -43, -42, -41, -37, -36, -37, -37, -38, -40, -39, -38, -39, -43, -43, -44, -42, -47, -42, -42, -45, -45, -45, -49, -51, -58, -66, -60,
      -59, -65, -64, -65, -59, -58, -64, -63, -62, -64, -59, -64, -64, -60, -64, -60, -65, -64, -60, -66, -64, -64, -64, -68, -67, -71, -66, -64, -68, -68, -64, -67,
      -67, -60, -67, -68, -63, -63, -63, -62, -68, -60, -60, -60, -64, -62, -54, -60, -59, -60, -64, -60, -65, -65, -58, -64, -58, -44, -40, -38, -37, -35, -36, -37,
      -38, -38, -38, -38, -38, -38, -42, -41, -45, -49, -53, -50, -53, -61, -58, -60, -50, -55, -59, -58, -54, -60, -60, -60, -58, -53, -63, -68, -64, -62, -53, -65,
      -64, -69, -68, -57, -40, -37, -38, -32, -26, -26, -25, -26, -27, -29, -35, -36, -37, -39, -41, -50, -53, -53, -55, -45, -38, -39, -29, -25, -25, -25, -25, -27,
      -27, -32, -36, -28];
    const db = Array.from({ length: 500 }, (_, i) => i >= 120 && i < 280 ? recorded[i - 120]! : (i >= 10 && i < 50) || (i >= 72 && i < 120) || (i >= 280 && i < 290) ? -30 : -65);
    const rms = db.map(v => 10 ** (v / 20));
    const said = [{ start: .1, end: .5, text: "ago" }, { start: .72, end: 1.3, text: "terrified" }, { start: 1.34, end: 1.5, text: "at." },
      { start: 2.46, end: 2.68, text: "Just" }, { start: 2.68, end: 2.86, text: "got" }];
    const heard: JoinPage = { mediaId: "mic", start: 0, end: 5,
      edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .1, end: .5 }, { start: .72, end: 1.6 }, { start: 2.04, end: 2.9 }] }) };
    const pace = { after: .06, before: .03 };
    const cut = wordCutRange(said, 1, 2, () => heard.edges, undefined, pace);
    // “Just” sounds from 2.48 s: the end is the pace's 0.03 s before it, past the hum (2.05–2.21 s).
    expect(cut.end).toBeCloseTo(2.48 - .03, 2);
    expect(cut.breath).toContain("Sound no word explains comes before “Just”: 0.16 s at up to -35 dBFS");
    // The join check keeps that end where the word's voice starts, rather than giving the hum back.
    const { p, tl } = fixture();
    const join = checkDialogueJoin(tl, p, { start: cut.start, end: cut.end }, [heard], undefined, pace);
    expect(join.end).toBeCloseTo(cut.end, 2);
  });
  it("says how far the nearest quiet or low point is in timeline seconds on a clip at half speed", () => {
    // The low point at -45 dBFS between “game” and “let” from the first test, 0.055 s of the recording before the
    // start: at half speed that is 0.11 s of the video.
    const said = [{ start: 1, end: 1.3, text: "this" }, { start: 1.3, end: 1.56, text: "game" }, { start: 1.56, end: 1.7, text: "let" },
      { start: 1.7, end: 1.8, text: "me" }, { start: 1.8, end: 2.1, text: "throw" }, { start: 2.1, end: 2.4, text: "them" }, { start: 3.6, end: 3.9, text: "next" }];
    const talk = [{ start: 1, end: 2.4 }, { start: 3.6, end: 3.9 }];
    const rms = Array.from({ length: 500 }, (_, i) => i >= 149 && i <= 151 ? .0056 : talk.some(v => v.start <= i/100 && i/100 < v.end) ? .12 : .001);
    const slow: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const { p, tl } = fixture();
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { speed: .5 })];
    const told = checkDialogueJoin(tl, p, { start: 3.14, end: 7 }, [slow]);
    expect(told).toMatchObject({ status: "review", inSound: ["start"] });
    expect(told.reason).toContain("The nearest quiet or low point is 0.11 s earlier at 3.03 s (-45 dBFS)");
  });
  it("only moves inward, past complete edge words, onto project frames in quiet audio", () => {
    const { p, tl } = fixture();
    const fixed = checkDialogueJoin(tl,p,{start:1.15,end:3.6},[page]);
    expect(fixed.status).toBe("adjusted");
    expect(fixed.start).toBeGreaterThan(1.44);
    expect(fixed.end).toBeLessThan(3.4);
    expect(fixed.start * 30).toBeCloseTo(Math.round(fixed.start * 30));
    expect(fixed.end * 30).toBeCloseTo(Math.round(fixed.end * 30));
    expect(fixed.reason).toMatch(/finish.*next/);
    expect(checkDialogueJoin(tl,p,{start:fixed.start,end:fixed.end},[page]).status).toBe("unchanged");
  });
  it("says which words the edges cut into as given, when it has somewhere else to put them", () => {
    const { p, tl } = fixture();
    const clips = (range: { start: number; end: number }, pages = [page]) => checkDialogueJoin(tl, p, range, pages).clipsAsGiven;
    // Moved, neither edge is in sound. A cut that keeps them as given plays part of each word.
    expect(checkDialogueJoin(tl, p, { start: 1.15, end: 3.6 }, [page])).not.toHaveProperty("inWord");
    expect(clips({ start: 1.15, end: 3.6 })).toEqual(["“finish”", "“next”"]);
    expect(clips({ start: 1.15, end: 2.8 })).toEqual(["“finish”"]);
    // Two frames inside a word are as much of it lost when the pause is a snap away.
    expect(checkDialogueJoin(tl, p, { start: 1.6, end: 3.47 }, [page])).toMatchObject({ status: "snapped", clipsAsGiven: ["“next”"] });
    // Within a frame of its word's start, in quiet, or moved back over a breath the transcript has no word for: nothing is cut into.
    const breath = { ...page, edges: joinEvidence(words, { from: 0, to: 5, speechActivity: [...voice.slice(0, 2), { start: 3.1, end: 3.94 }],
      peaks: levels.map((l, i) => i >= 155 && i < 170 ? .12 : l), rms: levels.map((l, i) => i >= 155 && i < 170 ? .12 : l) }) };
    for (const range of [{ start: 1.85, end: 2.8 }, { start: 1.7, end: 2.8 }, { start: 1.6, end: 3.43 }]) expect(clips(range)).toBeUndefined();
    expect(checkDialogueJoin(tl, p, { start: 1.6, end: 3.35 }, [breath]).reason).toMatch(/end moved 0\.\d\d s earlier into the pause\./);
    expect(clips({ start: 1.6, end: 3.35 }, [breath])).toBeUndefined();
    // Words said straight through. A save rounds an edge up to a frame into the words that go: that much of one is no
    // clipped word, and more is.
    const through = [{ start: 1, end: 1.38, text: "finish" }, { start: 1.38, end: 1.7, text: "first" }, { start: 3.4, end: 3.86, text: "next" }];
    const talk = [{ start: .98, end: 1.72 }, { start: 3.4, end: 3.94 }];
    const rms = Array.from({ length: 250 }, (_, i) => talk.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    const run: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(through, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    expect(checkDialogueJoin(tl, p, { start: 1.42, end: 2.8 }, [run])).toMatchObject({ status: "adjusted", reason: expect.stringContaining("to preserve “first”") });
    expect(clips({ start: 1.42, end: 2.8 }, [run])).toBeUndefined();
    expect(clips({ start: 1.5, end: 2.8 }, [run])).toEqual(["“first”"]);
  });
  it("says a word is cut into beside a low point as given, and that an edge on the low point cuts into none", () => {
    const { p, tl } = fixture();
    // “this game let me”, said in one breath, then a pause and “next”: the level falls between “game” and “let” at
    // 1.49–1.52 s, and the transcript ends “game” at 1.56 s.
    const said = [{ start: 1, end: 1.3, text: "this" }, { start: 1.3, end: 1.56, text: "game" }, { start: 1.56, end: 1.7, text: "let" }, { start: 1.7, end: 1.9, text: "me" },
      { start: 3.6, end: 3.9, text: "next" }];
    const talk = [{ start: 1, end: 1.9 }, { start: 3.6, end: 3.9 }];
    const rms = Array.from({ length: 500 }, (_, i) => i >= 149 && i <= 151 ? .001 : talk.some(v => v.start <= i / 100 && i / 100 < v.end) ? .12 : .001);
    const breath: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const check = (start: number) => checkDialogueJoin(tl, p, { start, end: 3.5 }, [breath]);
    // Left inside “game” or inside “let”, the cut takes the end of the one or plays the start of the other.
    for (const [start, word] of [[1.45, "“game”"], [1.62, "“let”"]] as const) {
      expect(check(start), `${start} s`).toMatchObject({ status: "snapped", clipsAsGiven: [word] });
      expect(checkDialogueJoin(tl, p, { start: check(start).start, end: 3.5 }, [breath]).clipsAsGiven).toBeUndefined();
    }
    expect(check(1.5).clipsAsGiven).toBeUndefined();
  });
  it("maps source evidence through offset and speed and ignores muted scratch sound", () => {
    const { p, tl } = fixture();
    tl.tracks[1]!.clips = [makeMediaClip("mic", 1, 4, 6, { speed: 2 })];
    tl.tracks[0]!.clips = [makeMediaClip("guest", 0, 4, 5, { volume: 0 })];
    const r = checkDialogueJoin(tl,p,{start:6.075,end:7.3},[page]);
    expect(r.status).toBe("adjusted");
    expect(1+(r.start-6)*2).toBeGreaterThan(1.44);
    expect(1+(r.end-6)*2).toBeLessThan(3.4);
    tl.tracks[0]!.clips[0] = makeMediaClip("guest", 0, 4, 5);
    expect(checkDialogueJoin(tl,p,{start:6.075,end:7.3},[page]).status).toBe("review");
  });
  it("keeps the original proposal when the word or acoustic evidence is incomplete", () => {
    const { p, tl } = fixture(); const range = { start:1.15,end:3.6 };
    for (const edges of [undefined, { ...page.edges!, quiet: [], valleys: [] }, { ...page.edges!, voice: [] },
      { ...page.edges!, words: [] }]) {
      expect(checkDialogueJoin(tl,p,range,[{...page,edges}])).toMatchObject({...range,status:"review"});
    }
    // Typed inside “finish”: keeping the word leaves nothing to trim, and as given both edges are in it, so the check
    // says so and the cut is never applied as given (unsureJoins cut).
    expect(checkDialogueJoin(tl,p,{start:1.15,end:1.3},[page])).toMatchObject({ status: "review", start: 1.15, end: 1.3, inWord: ["start", "end"] });
    expect(checkDialogueJoin(tl,p,{start:0,end:5},[]).status).toBe("unchanged");
  });
  it("places an edge under a second recording that has no words where the mic alone puts it, silent there or sounding", () => {
    const { p, tl } = fixture();
    const second = (level: number, speechActivity: typeof voice = []): JoinPage => ({ mediaId: "guest", start: 0, end: 5, edges: joinEvidence([], {
      from: 0, to: 5, peaks: Array<number>(250).fill(level), rms: Array<number>(250).fill(level), speechActivity }) });
    // The mic alone: a start 50 ms into “first” snaps onto the pause before it, a retake cut inside two words is narrowed, quiet edges stay.
    const ranges = [{ start: 1.85, end: 2.8 }, { start: 1.15, end: 3.6 }, { start: 1.7, end: 2.8 }];
    const alone = ranges.map(range => checkDialogueJoin(tl, p, range, [page]));
    expect(alone.map(r => r.status)).toEqual(["snapped", "adjusted", "unchanged"]);
    // A screen capture's own audio track plays with the mic: measured, silent from end to end, nothing said on it.
    // Every edge lands where the mic alone puts it.
    tl.tracks[0]!.clips = [makeMediaClip("guest", 0, 5, 0)];
    expect(ranges.map(range => checkDialogueJoin(tl, p, range, [page, second(.001)]))).toEqual(alone);
    // A music bed sounds at every edge and has no words to say what a move would cross. The mic has them, and its words
    // are the ones an edge left as given would clip. So does a second mic that hears the voice and has no transcript.
    const unplaced = "The scan lacks the voice activity or word timings to place this edge.";
    for (const heard of [[], voice]) {
      const under = ranges.map(range => checkDialogueJoin(tl, p, range, [page, second(.12, heard)]));
      expect(under.map(r => [r.start, r.end])).toEqual(alone.map(r => [r.start, r.end]));
      expect(under[1]).toEqual(alone[1]);
      // Where the mic is quiet only the music sounds. Nothing can place an edge there, and it holds back none the mic places.
      expect(under[0]).toMatchObject({ status: "snapped", reason: `${alone[0]!.reason} ${unplaced} The end stays as given.` });
      expect(under[2]).toMatchObject({ status: "review", reason: unplaced, unmeasured: true });
    }
    // An edge the mic itself leaves in doubt still waits.
    const doubt = { ...page.edges!, quiet: [{ start: 3.94, end: 5 }], valleys: [{ start: 1.45, end: 1.53 }] };
    expect(checkDialogueJoin(tl, p, { start: 1.15, end: 4.4 }, [{ ...page, edges: doubt }, second(.12)])).toMatchObject({ status: "partial",
      reason: expect.stringMatching(/voice activity continues/iu) });
    // One recording is judged as before: its edge on sound, with no voice activity or no words read, stays unmeasured.
    tl.tracks[0]!.clips = [];
    for (const edges of [{ ...page.edges!, voice: [] }, { ...page.edges!, words: [] }]) {
      expect(checkDialogueJoin(tl, p, ranges[1]!, [{ ...page, edges }])).toMatchObject({ ...ranges[1], status: "review", unmeasured: true,
        reason: expect.stringContaining(unplaced) });
    }
  });
  it("preserves a repairable edge when the opposite one remains uncertain, and flags speech-detector disagreement", () => {
    const { p, tl } = fixture();
    const edges = { ...page.edges!, quiet: [{ start:1.44,end:1.78 }], valleys: [] };
    const range = {start:1.15,end:3.6};
    const partial = checkDialogueJoin(tl,p,range,[{...page,edges}]);
    expect(partial).toMatchObject({status:"partial",end:3.6});
    expect(partial.start).toBeGreaterThan(1.44);
    expect(partial.reason).toContain("next");
    // A short trough under active voice stays an audition. A long one is measured silence.
    const valley = checkDialogueJoin(tl,p,{start:1.15,end:4.4},[{...page,edges:{...edges,quiet:[],valleys:[{start:1.45,end:1.53}]}}]);
    expect(valley.status).toBe("partial");
    expect(valley.reason).toMatch(/voice activity continues/i);
    const trough = checkDialogueJoin(tl,p,{start:1.15,end:3.6},[{...page,edges:{...edges,quiet:[],valleys:[{start:1.44,end:1.78},{start:2.26,end:3.4}]}}]);
    expect(trough.status).toBe("adjusted");
  });
  it("does not skip a neighboring word or use a coarse waveform", () => {
    const { p, tl } = fixture();
    const edges={...page.edges!,valleys:[],quiet:[{start:1.85,end:2.1}]};
    // The end sits at room tone between words, so only the start, inside “finish”, is left for the editor.
    expect(checkDialogueJoin(tl,p,{start:1.15,end:4.4},[{...page,edges}])).toMatchObject({ status: "partial", start: 1.15 });
    const tiny = { start: 1.40, end: 1.41, text: "a" };
    expect(checkDialogueJoin(tl,p,{start:1.15,end:4.4},[{...page,edges:{...page.edges!,words:[...words,tiny]}}]).status).toBe("review");
    expect(checkDialogueJoin(tl,p,{start:1.15,end:4.4},[{...page,audioStream:2}]).status).toBe("review");
    expect(joinEvidence(words,{from:0,to:5,peaks:[.001],rms:[.001],speechActivity:voice})).toBeUndefined();
  });
  it("checks the recording at an edge the transcript calls a word gap", () => {
    const { p, tl } = fixture();
    // The transcript ends “finish” at 1.38, but the voice runs to 1.44. A cut at 1.40 would clip its tail.
    // The edge lands in the pause 0.05 s after the voice ends (1.49), on the nearest frame.
    const tail = checkDialogueJoin(tl,p,{start:1.40,end:2.8},[page]);
    expect(tail).toMatchObject({ status: "snapped", start: expect.closeTo(45/30, 5), end: 2.8 });
    expect(tail.reason).toMatch(/into the pause/);
    expect(checkDialogueJoin(tl,p,{start:tail.start,end:tail.end},[page]).status).toBe("unchanged");
  });
  it("places an end that gives back the start of the kept word, however far into the pause, without asking", () => {
    const { p, tl } = fixture();
    // “next” is timed from 3.4 s, but its sound starts at 3.1 s. An end at 3.38 s, typed from the transcript, is in that
    // sound and in no word; the quiet before it is 0.3 s back. Nothing kept is cut and nothing removed plays.
    const early = [{ start: .98, end: 1.44 }, { start: 1.8, end: 2.26 }, { start: 3.1, end: 3.94 }];
    const rms = Array.from({ length: 250 }, (_, i) => early.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    const pages = [{ ...page, edges: joinEvidence(words, { from: 0, to: 5, peaks: rms, rms, speechActivity: early }) }];
    const placed = checkDialogueJoin(tl, p, { start: 2.6, end: 3.38 }, pages);
    expect(placed.status).toBe("snapped");
    expect(placed.end).toBeLessThan(3.1);
    expect(placed.reason).toMatch(/end moved 0\.\d+ s earlier into the pause\./);
    // An end inside a word is still a question of which words were meant: it waits for the editor.
    expect(checkDialogueJoin(tl, p, { start: 2.6, end: 3.6 }, pages).status).not.toBe("snapped");
  });
  it("trims a fragment of the removed take onto the silence before it", () => {
    const { p, tl } = fixture();
    // The removal should start before “first”, but begins 50 ms after its onset. The nearest silent frame
    // (53/30) is only a fragment trim, so it still snaps, and the edge then sits 0.05 s after “finish”, on a frame.
    const fragment = checkDialogueJoin(tl,p,{start:1.85,end:2.8},[page]);
    expect(fragment.status).toBe("snapped");
    expect(fragment.start).toBeCloseTo(45/30);
    expect(fragment.reason).toMatch(/earlier.*first/);
  });
  it("trusts measured silence over a stretched word timing", () => {
    const { p, tl } = fixture();
    const stretched = [...words, { start: 2.3, end: 3.35, text: "um" }];
    const edges = joinEvidence(stretched, { from: 0, to: 5, peaks: levels, rms: levels, speechActivity: voice })!;
    expect(checkDialogueJoin(tl,p,{start:2.8,end:3.2},[{...page,edges}]).status).toBe("unchanged");
  });
  it("describes the audio around each edge for the editing model", () => {
    const { p, tl } = fixture();
    const [start, end] = joinAudio(tl,p,{start:1.40,end:2.8},[page]);
    expect(start).toMatchObject({ edge: "start", at: 1.4, sound: "sound", quietAfter: 1.47 });
    expect(start!.levels).toMatch(/^(-?\d+ ){15}\| -?\d+/);
    expect(start!.words).toContain("finish[1.00-1.38]");
    expect(end).toMatchObject({ edge: "end", sound: "quiet" });
  });
  it("pads an edge it places: air after kept speech, air before speech resumes, split when the pause is short", () => {
    expect(padEdge({ start: 1, end: 2 }, "start")).toBeCloseTo(1 + AIR_AFTER_SPEECH);
    expect(padEdge({ start: 1, end: 2 }, "end")).toBeCloseTo(2 - AIR_BEFORE_SPEECH);
    // 0.08 s is shorter than the two together; both edges take the same proportional point.
    expect(padEdge({ start: 1, end: 1.08 }, "start")).toBeCloseTo(1.04);
    expect(padEdge({ start: 1, end: 1.08 }, "end")).toBeCloseTo(1.04);
    // An edge already in silence is the model's pacing and stays where it is.
    const { p, tl } = fixture();
    expect(checkDialogueJoin(tl,p,{start:1.7,end:2.8},[page])).toMatchObject({ status: "unchanged", start: 1.7 });
    // Moving an end edge out of “next” leaves 0.05 s before it resumes, on the nearest frame.
    const end = checkDialogueJoin(tl,p,{start:2.4,end:3.45},[page]);
    expect(end.status).toBe("snapped");
    expect(end.end).toBeCloseTo(101/30);
  });
  it("puts an edge beside the kept word when a deep trough lies inside the quiet run", () => {
    // The room goes almost silent from 2.5 to 2.9 s, inside the quiet that runs from “first” to “next”. The trough is
    // listed beside that run, and the edge before “next” used to land at the trough's end, half a second early.
    const at = () => ({ ...page.edges!, valleys: [{ start: 2.5, end: 2.9 }] });
    const cut = wordCutRange(words, 1, 1, at);
    expect(cut.start).toBeCloseTo(1.44 + AIR_AFTER_SPEECH);
    expect(cut.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
    // A pause named by its word is trimmed the same way: “first” ends at 2.2 s by its timing and sounds until 2.26 s.
    const pause = pauseCutRange(words[1]!, words[2]!, at);
    expect(pause).toMatchObject({ problems: [], plays: expect.closeTo(1.2) });
    // No closer to the sound than the quiet's margin: the word sounds to 2.26 s.
    expect(pause.start).toBeCloseTo(Math.max(2.2 + AIR_AFTER_SPEECH, 2.26 + .03));
    expect(pause.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
  });
  it("places a join's room tone by the pace it is given, and keeps its quiet before the voice whatever the pause", () => {
    const at = () => ({ ...page.edges!, valleys: [{ start: 2.5, end: 2.9 }] });
    const pace = { after: .05, before: .05 };
    const cut = wordCutRange(words, 1, 1, at, undefined, pace);
    expect(cut.start).toBeCloseTo(1.44 + .05);
    expect(cut.end).toBeCloseTo(3.4 - .05);
    // A leave of 0.4 s keeps the pace's 0.05 s before the voice. The rest of the pause plays before the cut.
    const pause = pauseCutRange(words[1]!, words[2]!, at, .4, pace);
    expect(pause.start).toBeCloseTo(2.2 + .35);
    expect(pause.end).toBeCloseTo(3.4 - .05);
  });
  it("plays a beat held before the voice after the cut, and keeps the cut tight after the last word", () => {
    // neon 12:42 kept 0.6 s “before the next demo”, and 0.55 s of it played after “Blender”, where he looked down at
    // his laptop (2026-11-20). A beat asked for after the cut plays there, however long.
    const at = () => ({ ...page.edges!, valleys: [{ start: 2.5, end: 2.9 }] });
    const pace = { after: .05, before: .05 };
    // “first” sounds until 2.26 s, so the cut goes just inside the quiet after it.
    const beat = pauseCutRange(words[1]!, words[2]!, at, .6, pace, .55);
    expect(beat.start).toBeCloseTo(2.26 + .03);
    expect(beat.end).toBeCloseTo(3.4 - .55);
    const held = wordCutRange(words, 1, 1, at, .3, pace, .25);
    expect([held.start, held.end]).toEqual([expect.closeTo(1.44 + .05), expect.closeTo(3.4 - .25)]);
  });
  it("trims a pause between its words' sound, wherever their timings put them", () => {
    // “done … I think”: “I” sounds 2.40–2.50 s and is timed 60 ms late. The quiet after it ended a trim of the pause
    // before it, which took “I” out whole.
    const said = [{ start: 1, end: 1.4, text: "done" }, { start: 2.46, end: 2.56, text: "I" }, { start: 3.2, end: 3.6, text: "think" }];
    const sounds = [{ start: 1, end: 1.4 }, { start: 2.4, end: 2.5 }, { start: 3.2, end: 3.6 }];
    const rms = Array.from({ length: 250 }, (_, i) => sounds.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const heard = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds });
    const before = pauseCutRange(said[0]!, said[1]!, () => heard, .25);
    expect(before.end).toBeLessThanOrEqual(2.4);
    // Timed 60 ms early, the quiet before it started a trim of the pause after it.
    const early = [said[0]!, { start: 2.34, end: 2.44, text: "I" }, said[2]!];
    const after = pauseCutRange(early[1]!, early[2]!, () => joinEvidence(early, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds }), .25);
    expect(after.start).toBeGreaterThanOrEqual(2.5);
  });
  it("trims nothing from a pause asked to play at its full length, whatever sounds in the middle of it", () => {
    // A breath at 2.7–2.9 s splits the quiet between “first” and “next” in two. Each edge used to be pulled into the
    // quiet run beside its word, so a pause asked to stay 1.2 s long still lost the breath and the quiet around it.
    const breath = [...voice, { start: 2.7, end: 2.9 }];
    const rms = Array.from({ length: 250 }, (_, i) => breath.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const split = joinEvidence(words, { from: 0, to: 5, peaks: rms, rms, speechActivity: breath });
    const pause = pauseCutRange(words[1]!, words[2]!, () => split, 1.2);
    expect(pause.end - pause.start).toBeLessThan(.04);
    // Asked for less, the pause is still trimmed, breath and all.
    const shorter = pauseCutRange(words[1]!, words[2]!, () => split, .4);
    expect(shorter.start).toBeLessThan(2.7);
    expect(shorter.end).toBeGreaterThan(2.9);
  });
  it("puts a seconds edge at the room-tone dip between two words said in one breath instead of holding the cut", () => {
    const { p, tl } = fixture();
    // “one two”, run together with a 40 ms dip at 1.48–1.52 s, then a pause and “three”.
    const said = [{ start: 1, end: 1.5, text: "one" }, { start: 1.5, end: 2, text: "two" }, { start: 2.6, end: 3, text: "three" }];
    const rms = Array.from({ length: 250 }, (_, i) => i === 74 || i === 75 ? .0005 : (i >= 50 && i < 100) || (i >= 130 && i < 150) ? .12 : .001);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2 }, { start: 2.6, end: 3 }] });
    const pages: JoinPage[] = [{ mediaId: "mic", start: 0, end: 5, edges }];
    // The cut starts just inside “two”: the edge goes back to the boundary, not half a second on into the pause.
    expect(checkDialogueJoin(tl, p, { start: 1.53, end: 2.3 }, pages)).toMatchObject({ status: "snapped", start: 1.5, end: 2.3,
      reason: expect.stringContaining("lowest level between the words (-66 dBFS)") });
    // Both edges at dips: a removal from the middle of running speech still goes to the editor.
    const both = Array.from({ length: 250 }, (_, i) => i === 74 || i === 75 || i === 124 || i === 125 ? .0005 : i >= 50 && i < 150 ? .12 : .001);
    const run = [{ start: 1, end: 1.5, text: "one" }, { start: 1.5, end: 2.5, text: "two" }, { start: 2.5, end: 3, text: "three" }];
    const ran = joinEvidence(run, { from: 0, to: 5, peaks: both, rms: both, speechActivity: [{ start: 1, end: 3 }] });
    expect(checkDialogueJoin(tl, p, { start: 1.53, end: 2.47 }, [{ mediaId: "mic", start: 0, end: 5, edges: ran }])).toMatchObject({ status: "review",
      reason: expect.stringContaining("No pause on either side") });
  });

  it("holds a word cut from the middle of running speech, with a dip on both sides and a pause on neither", () => {
    // “at the the base”, said in one breath, with 20 ms dips either side of the first “the”.
    const run = [{ start: 1, end: 1.2, text: "at" }, { start: 1.2, end: 1.4, text: "the" }, { start: 1.4, end: 1.6, text: "the" }, { start: 1.6, end: 2, text: "base" }];
    const rms = Array.from({ length: 150 }, (_, i) => i === 60 || i === 70 ? .001 : i >= 50 && i < 100 ? .12 : .001);
    const edges = joinEvidence(run, { from: 0, to: 3, peaks: rms, rms, speechActivity: [{ start: 1, end: 2 }] });
    const cut = wordCutRange(run, 1, 1, () => edges);
    expect(cut.dips).toHaveLength(2);
    expect(cut.problems).toEqual(["No pause on either side of “the”: both edges sit between words that run together."]);
  });
  it("keeps a start edge before the middle of a named word too quiet to locate", () => {
    // “nice you can”: a faint “you” runs on from “nice” with no pause and the room is quiet for the last 40 ms of its
    // timing. The edge went to that quiet, past the middle of the “you” the cut names, and the save was refused for
    // playing “you” twice (2026-11-17).
    const said = [{ start: 1, end: 1.5, text: "nice" }, { start: 1.5, end: 1.62, text: "you" }, { start: 1.62, end: 1.8, text: "can" }, { start: 2.6, end: 3, text: "see" }];
    const rms = Array.from({ length: 250 }, (_, i) => i >= 50 && i < 75 ? .12 : i >= 75 && i < 79 ? .006 : i >= 79 && i < 81 ? .0002 : (i >= 81 && i < 90) || (i >= 130 && i < 150) ? .12 : .001);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 1.8 }, { start: 2.6, end: 3 }] });
    const cut = wordCutRange(said, 1, 2, () => edges);
    expect(cut.start).toBeLessThanOrEqual(1.56);
    // The join check keeps it there too: the quiet is past the middle of “you”, and moving onto it would leave “you” playing.
    const { p, tl } = fixture();
    const joined = checkDialogueJoin(tl, p, { start: cut.start, end: cut.end }, [{ mediaId: "mic", start: 0, end: 5, edges }]);
    expect(joined.start).toBeLessThanOrEqual(1.56);
  });
  it("puts a dip edge in the middle of the room tone between two words, not on its last bucket before the next word", () => {
    // “one two”: room tone from 1.44 to 1.52 s, deepest in its last 20 ms, then “two” starts. A pause, then “three”.
    const said = [{ start: 1, end: 1.5, text: "one" }, { start: 1.5, end: 2, text: "two" }, { start: 2.6, end: 3, text: "three" }];
    const rms = Array.from({ length: 250 }, (_, i) => i === 75 ? .0002 : i >= 72 && i < 75 ? .0008 : (i >= 50 && i < 100) || (i >= 130 && i < 150) ? .12 : .001);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2 }, { start: 2.6, end: 3 }] });
    const cut = wordCutRange(said, 1, 1, () => edges);
    expect(cut.dips).toEqual(["No pause between “one” and “two”: the start is at the lowest level between them (-74 dBFS)."]);
    // The lowest bucket is 1.50–1.52 s, with “two” sounding from 1.52. The middle of the dip leaves 40 ms either side.
    expect(cut.start).toBeCloseTo(1.48);
    expect(cut.room.start).toEqual({ start: expect.closeTo(1.44), end: expect.closeTo(1.52) });
  });

  it("starts a cut in the silence after the kept word when the first removed word has no sound of its own", () => {
    // “period.” then a “Thank” nobody said, which the aligner leaves with no time right after it, then a long silence
    // and “you” two seconds on. The kept word's tail dips 40 ms before it ends.
    const said = [{ start: 1, end: 1.5, text: "period." }, { start: 1.5, end: 1.5, text: "Thank" }, { start: 3.5, end: 3.8, text: "you." }, { start: 4.4, end: 4.8, text: "And" }];
    const sounds = [{ start: 1, end: 1.5 }, { start: 3.5, end: 3.8 }, { start: 4.4, end: 4.8 }];
    const rms = Array.from({ length: 250 }, (_, i) => i === 73 ? .0008 : sounds.some(v => v.start <= i / 50 && i / 50 < v.end) ? .1 : .0002);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds });
    const cut = wordCutRange(said, 1, 2, () => edges);
    expect(cut.dips).toEqual([]);
    expect(cut.start).toBeCloseTo(1.5 + AIR_AFTER_SPEECH);
  });

  it("takes no breath over a very quiet room for a valley an edge can sit in", () => {
    // Room tone at -80 dBFS, and a breath at -55 dBFS while the voice detector is still on: under the fixed valley level.
    const said = [{ start: 1, end: 1.5, text: "quota." }, { start: 2.5, end: 3, text: "I" }];
    const rms = Array.from({ length: 200 }, (_, i) => (i >= 50 && i < 75) || (i >= 125 && i < 150) ? .1 : i >= 78 && i < 84 ? .0018 : .0001);
    const edges = joinEvidence(said, { from: 0, to: 4, peaks: rms, rms, speechActivity: [{ start: 1, end: 1.7 }, { start: 2.5, end: 3 }] })!;
    expect(edges.valleys.some(v => v.start < 1.6 && 1.6 < v.end)).toBe(false);
    expect(edges.valleys.some(v => v.start <= 1.52 && 1.54 <= v.end)).toBe(true);
  });

  it("ends a cut where a kept word sounds, when the transcript times it in the pause before", () => {
    // “…got you. <1.2 s> Alright, so”, transcribed “got you all <1.2 s> right so”: the “all” of “alright” timed in the
    // quiet straight after “you”. Cutting “got you” used to end before that “all” and keep the whole pause.
    const said = [{ start: .5, end: .9, text: "this" }, { start: 1.4, end: 1.6, text: "got" }, { start: 1.6, end: 1.76, text: "you" },
      { start: 1.76, end: 1.93, text: "all" }, { start: 3.12, end: 3.3, text: "right" }, { start: 3.3, end: 3.46, text: "so" }];
    const sounds = [{ start: .5, end: .9 }, { start: 1.4, end: 1.76 }, { start: 3.0, end: 3.46 }];
    const rms = Array.from({ length: 200 }, (_, i) => sounds.some(v => v.start <= i / 50 && i / 50 < v.end) ? .1 : .0005);
    const edges = joinEvidence(said, { from: 0, to: 4, peaks: rms, rms, speechActivity: sounds });
    const cut = wordCutRange(said, 1, 2, () => edges);
    expect(cut.end).toBeCloseTo(3.0 - AIR_BEFORE_SPEECH);
    expect(cut.problems).toEqual([]);
    expect(cut.retimed).toEqual([expect.stringContaining("its sound starts at 3 s")]);
    // A breath before the word is under speaking level and goes with the pause; a kept word that does sound where it
    // is timed keeps its edge.
    const breath = rms.map((v, i) => i >= 120 && i < 126 ? .015 : v);
    expect(wordCutRange(said, 1, 2, () => joinEvidence(said, { from: 0, to: 4, peaks: breath, rms: breath, speechActivity: sounds })).end).toBeCloseTo(3.0 - AIR_BEFORE_SPEECH);
    const spoken = rms.map((v, i) => i >= 88 && i < 96 ? .1 : v);
    const plain = wordCutRange(said, 1, 2, () => joinEvidence(said, { from: 0, to: 4, peaks: spoken, rms: spoken, speechActivity: [...sounds, { start: 1.76, end: 1.92 }] }));
    expect(plain.end).toBeLessThan(1.8);
    expect(plain.retimed).toEqual([]);
  });

  it("reads a word timed too short to say, on its neighbour's sound, where the speech beside it has no word", () => {
    // “Opus 5.5 · and the… · and GPT”, transcribed with “5.5” in 80 ms at the start of the first “and”, and the
    // “five point five” after “Opus” carrying no word. Cutting the first “and” found no quiet between “5.5” and “and”.
    const said = [{ start: 1, end: 1.3, text: "Opus" }, { start: 2.53, end: 2.61, text: "5.5" }, { start: 2.61, end: 2.85, text: "and" },
      { start: 4, end: 4.16, text: "and" }, { start: 4.16, end: 4.5, text: "GPT" }];
    const sounds = [{ start: 1, end: 2.2 }, { start: 2.5, end: 2.9 }, { start: 4, end: 4.5 }];
    const rms = Array.from({ length: 250 }, (_, i) => sounds.some(v => v.start <= i / 50 && i / 50 < v.end) ? .1 : .0005);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds })!;
    expect(edges.words[1]).toEqual({ text: "5.5", start: expect.closeTo(1.3), end: expect.closeTo(2.2), timed: { start: 2.53, end: 2.61 } });
    const cut = wordCutRange(said, 2, 2, () => edges);
    expect(cut.problems).toEqual([]);
    expect(cut.start).toBeCloseTo(2.2 + AIR_AFTER_SPEECH);
    expect(cut.end).toBeCloseTo(4 - AIR_BEFORE_SPEECH);
    expect(cut.retimed).toEqual([expect.stringContaining("the kept “5.5” at 2.53–2.61 s, too short to say it")]);
    // A word in that speech explains it, and a word as long as it sounds owns its timing: nothing moves.
    const five = [...said.slice(0, 1), { start: 1.3, end: 2.2, text: "five" }, ...said.slice(1)];
    expect(joinEvidence(five, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds })!.words.some(w => "timed" in w)).toBe(false);
    // Nor does it move past another word: “and you know”, with “you” in 4 ms at the end of “and”, “know” in the quiet after
    // it and both said in the speech that follows.
    const order = [{ start: 1, end: 1.3, text: "and" }, { start: 1.3, end: 1.304, text: "you" }, { start: 1.304, end: 1.48, text: "know" }, { start: 2.3, end: 2.6, text: "right" }];
    const later = [{ start: 1, end: 1.32 }, { start: 1.55, end: 1.95 }, { start: 2.3, end: 2.6 }];
    const levelsLater = Array.from({ length: 250 }, (_, i) => later.some(v => v.start <= i / 50 && i / 50 < v.end) ? .1 : .0005);
    expect(joinEvidence(order, { from: 0, to: 5, peaks: levelsLater, rms: levelsLater, speechActivity: later })!.words.some(w => "timed" in w)).toBe(false);
    const short = said.map((w, i) => i === 1 ? { ...w, text: "a" } : w);
    expect(joinEvidence(short, { from: 0, to: 5, peaks: rms, rms, speechActivity: sounds })!.words.some(w => "timed" in w)).toBe(false);
  });

  it("saves a placed edge on the frame nearest to it inside the quiet it was measured in, and leaves it when none fits", () => {
    const same = (t: number) => t;
    // At 30 fps frames fall at 2.333 and 2.367 s. Rounded inward, a start at 2.35 s would be saved at 2.367.
    expect(edgeOnFrame(2.35, { start: 2.29, end: 3.37 }, 30, same)).toBeCloseTo(70 / 30);
    // A dip narrower than a frame holds none: the edge stays where the level put it.
    expect(edgeOnFrame(1.48, { start: 1.47, end: 1.49 }, 30, same)).toBe(1.48);
    // The frame must be inside the quiet, even when a nearer one is just outside it.
    expect(edgeOnFrame(2.31, { start: 2.305, end: 2.4 }, 30, same)).toBeCloseTo(70 / 30);
    expect(edgeOnFrame(2.35, undefined, 30, same)).toBe(2.35);
    // Frames are the version's, so a clip placed off the recording's clock moves them.
    expect(edgeOnFrame(12.36, { start: 2.29, end: 3.37 }, 30, t => t + 10.01)).toBeCloseTo(371 / 30);
  });

  it("moves an edge given in quiet onto a quiet frame when the frame the engine rounds to has the next word's sound", () => {
    const { p, tl } = fixture();
    // “one”, a pause, “next”, a pause, “end” at 4.0 s.
    const said = [{ start: 1, end: 1.4, text: "one" }, { start: 2.32, end: 2.8, text: "next" }, { start: 4, end: 4.5, text: "end" }];
    const rms = Array.from({ length: 250 }, (_, i) => (i >= 50 && i < 70) || (i >= 116 && i < 140) || (i >= 200 && i < 225) ? .12 : .001);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 1.4 }, { start: 2.32, end: 2.8 }, { start: 4, end: 4.5 }] });
    const pages: JoinPage[] = [{ mediaId: "mic", start: 0, end: 5, edges }];
    // An end at 2.255 s is rounded down to frame 67 (2.233 s), which is quiet too: it stays as given.
    expect(checkDialogueJoin(tl, p, { start: 1.6, end: 2.255 }, pages)).toMatchObject({ status: "unchanged", start: 1.6, end: 2.255 });
    // A start at 3.97 s is rounded up to frame 120 (4.0 s), where “end” begins: it goes on frame 119, inside the quiet.
    const check = checkDialogueJoin(tl, p, { start: 3.97, end: 4.9 }, pages);
    expect(check.status).toBe("unchanged");
    expect(check.start).toBeCloseTo(119 / 30);
    expect(quietFrameNote({ start: 3.97, end: 4.9 }, check)).toBe("Moved the start from 3.970 s to 3.967 s, onto a quiet frame: the recording is quiet at the edge, and the whole frame it would be saved on has sound.");
    expect(quietFrameNote({ start: 1.6, end: 2.255 }, { start: 1.6, end: 2.255 })).toBeUndefined();
  });

  it("counts the sound in the level bucket an edge falls in on the side most of the bucket is on", () => {
    // One loud 20 ms bucket, 1.00–1.02 s.
    const rms = Array.from({ length: 250 }, (_, i) => i === 50 ? .12 : .001);
    const pages: JoinPage[] = [{ mediaId: "mic", start: 0, end: 5, edges: joinEvidence([], { from: 0, to: 5, peaks: rms, rms, speechActivity: [] }) }];
    // A cut starting at 1.015 s keeps most of that bucket: its sound is kept, not removed beside the edge.
    expect(soundBesideEdge(pages, "mic", 0, 1.015, "out", .06)).toBeUndefined();
    // Starting at 1.005 s, most of the bucket goes with the cut.
    expect(soundBesideEdge(pages, "mic", 0, 1.005, "out", .06)).toBe(0);
    // And the same for a cut's end: at 1.005 s most of the bucket plays after it, at 1.015 s most of it is removed.
    expect(soundBesideEdge(pages, "mic", 0, 1.005, "in", .06)).toBeUndefined();
    expect(soundBesideEdge(pages, "mic", 0, 1.015, "in", .06)).toBe(0);
    expect(soundBesideEdge(pages, "mic", 0, 1.05, "in", .06)).toBeCloseTo(.03);
  });

  it("puts a cut that asks for no air before the voice on the word's first sound", () => {
    const at = () => page.edges;
    // “next” is at speaking level the moment it starts (3.4 s): the edge goes to the end of the quiet and no further.
    const hard = wordCutRange(words, 1, 1, at, .3, undefined, 0);
    expect([hard.start, hard.end, hard.room.end!.end]).toEqual([expect.closeTo(1.44 + .3), expect.closeTo(3.4), expect.closeTo(3.4)]);
    expect(edgeOnFrame(hard.end, hard.room.end, 24, t => t)).toBeCloseTo(81 / 24);
    // A soft start takes 60 ms to reach that level. The edge may sit on its first 20 ms, so the nearest frame can be the word's first.
    const rising = levels.map((level, i) => i >= 170 && i < 173 ? .005 : level);
    const soft = joinEvidence(words, { from: 0, to: 5, peaks: rising, rms: rising, speechActivity: voice });
    const onSoft = wordCutRange(words, 1, 1, () => soft, .3, undefined, 0);
    expect([onSoft.end, onSoft.room.end!.end]).toEqual([expect.closeTo(3.4), expect.closeTo(3.42)]);
    expect(edgeOnFrame(onSoft.end, onSoft.room.end, 24, t => t)).toBeCloseTo(82 / 24);
    // A pause named by the word it follows goes the same way.
    const pause = pauseCutRange(words[1]!, words[2]!, at, .3, undefined, 0);
    expect([pause.start, pause.end, pause.room.end!.end]).toEqual([expect.closeTo(2.5), expect.closeTo(3.4), expect.closeTo(3.4)]);
    // The checks read such an edge as the word's start, not a cut through sound.
    const { p, tl } = fixture();
    expect(checkDialogueJoin(tl, p, { start: 2.6, end: 3.4 }, [page])).toMatchObject({ status: "unchanged", end: 3.4 });
    expect(clipEdgeSound([page], "mic", 0, 3.4, "in")).toBeUndefined();
    expect(clipEdgeSound([{ ...page, edges: soft }], "mic", 0, 3.42, "in")).toBeUndefined();
  });

  it("follows the quiet past a detector that starts before the word does, as far as the level stays in the room", () => {
    // The detector calls “next” from 2.9 s. The recording is at room level until the word starts at 3.4 s.
    const early = voice.map(v => v.start === 3.4 ? { ...v, start: 2.9 } : v);
    const run = (rms: number[]) => joinEvidence(words, { from: 0, to: 5, peaks: rms, rms, speechActivity: early })!.quiet.at(-2);
    expect(run(levels)).toEqual({ start: expect.closeTo(2.26), end: expect.closeTo(3.4) });
    // A lone tick in that stretch is not the word. A sound that rises out of the room is: a soft start ends the quiet.
    expect(run(levels.map((l, i) => i === 160 ? .004 : l))!.end).toBeCloseTo(3.4);
    expect(run(levels.map((l, i) => i >= 165 && i < 170 ? .005 : l))!.end).toBeCloseTo(3.3);
    // A breath before the word, then ticks in the quiet that follows it: the quiet beside the word is one silence, and
    // the edge goes after the breath.
    const fine = Array.from({ length: 500 }, (_, i) => voice.some(v => v.start <= i/100 && i/100 < v.end) ? .12 : i >= 290 && i < 320 ? .004 : i === 327 || i === 333 ? .003 : .0004);
    const breath = joinEvidence(words, { from: 0, to: 5, peaks: fine, rms: fine, speechActivity: [...voice.slice(0, 2), { start: 2.9, end: 3.2 }, voice[2]!] })!;
    expect(breath.quiet.at(-2)).toEqual({ start: expect.closeTo(3.2), end: expect.closeTo(3.4) });
    expect(wordCutRange(words, 1, 1, () => breath).end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH, 1);
    // The edge goes beside the word, not half a second before it.
    const cut = wordCutRange(words, 1, 1, () => joinEvidence(words, { from: 0, to: 5, peaks: levels, rms: levels, speechActivity: early }));
    expect(cut.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
  });

  it("cuts in the room right after the kept word, before a breath the speech detector runs on through", () => {
    // “simulation.” sounds to 1.4 s. The room for 80 ms, a breath 30 dB under the voice to 1.6 s, the room again, “I”
    // at 1.82 s. The detector is on from the word to the end of “thought”, so the only gap is the trough after the breath.
    const said = [{ start: 1, end: 1.4, text: "simulation." }, { start: 1.82, end: 2, text: "I" }, { start: 2, end: 2.3, text: "thought" }, { start: 3, end: 3.4, text: "test" }];
    const sound = [[1, 1.4], [1.82, 2.3], [3, 3.4]];
    const rms = Array.from({ length: 250 }, (_, i) => sound.some(([a, b]) => a! <= i/50 && i/50 < b!) ? .12 : i/50 >= 1.48 && i/50 < 1.6 ? .003 : i/50 >= 1.4 && i/50 < 1.82 ? .0008 : .0004);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2.32 }, { start: 3, end: 3.42 }] })!;
    const cut = wordCutRange(said, 1, 2, () => edges, undefined, { after: .18, before: .06 });
    expect(cut.start).toBeGreaterThan(1.4);
    expect(cut.start).toBeLessThan(1.48);
  });

  it("starts the cut before a breath after the kept word by default, after it when asked to keep it, and names the breath either way", () => {
    // The breath of “cube simulation.” as above: the room 1.4–1.48 s, the breath at -50 dBFS to 1.6 s, the room again
    // to “I” at 1.82 s. Whether the breath plays is the model's call, by its skill (2026-11-21).
    const said = [{ start: 1, end: 1.4, text: "simulation." }, { start: 1.82, end: 2, text: "I" }, { start: 2, end: 2.3, text: "thought" }, { start: 3, end: 3.4, text: "test" }];
    const sound = [[1, 1.4], [1.82, 2.3], [3, 3.4]];
    const rms = Array.from({ length: 250 }, (_, i) => sound.some(([a, b]) => a! <= i/50 && i/50 < b!) ? .12 : i/50 >= 1.48 && i/50 < 1.6 ? .003 : i/50 >= 1.4 && i/50 < 1.82 ? .0008 : .0004);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2.32 }, { start: 3, end: 3.42 }] })!;
    const measured = "A breath follows “simulation”: 0.12 s at up to -50 dBFS (32 dB under the word), in no word; the cut starts ";
    const cut = wordCutRange(said, 1, 2, () => edges);
    expect(cut.start).toBeCloseTo(1.44);
    expect(cut.room.start).toEqual({ start: expect.closeTo(1.43), end: expect.closeTo(1.45) });
    expect(cut.breath).toBe(measured + "before it (breath cut).");
    expect(wordCutRange(said, 1, 2, () => edges, undefined, undefined, undefined, "cut")).toEqual(cut);
    // Kept, the start goes in the quiet after the breath, padded as any edge in quiet is; the end doesn't move.
    const kept = wordCutRange(said, 1, 2, () => edges, undefined, undefined, undefined, "keep");
    expect(kept.start).toBeCloseTo(1.6 + AIR_AFTER_SPEECH);
    expect(kept.room.start).toEqual({ start: expect.closeTo(1.63), end: expect.closeTo(1.79) });
    expect(kept.end).toBeCloseTo(cut.end);
    expect(kept.breath).toBe(measured + "after it, so it plays (breath keep).");
    expect([cut.problems, cut.dips, kept.problems, kept.dips]).toEqual([[], [], [], []]);
    // With no breath there, nothing is said, and keeping one changes nothing.
    const plain = wordCutRange(words, 1, 1, () => page.edges, undefined, undefined, undefined, "keep");
    expect(plain).toEqual(wordCutRange(words, 1, 1, () => page.edges));
    expect(plain).not.toHaveProperty("breath");
  });

  it("keeps a breath the quiet after the word holds when asked, and names it either way", () => {
    // “yeah, it's okay”: the room 0.1 s after “okay”, then a breath 28 dB under the voice for 0.2 s with the detector
    // still on, then the quiet up to “so”. The quiet starts where the room came back, breath and all (2026-11-18).
    const said = [{ start: .6, end: 1, text: "it's" }, { start: 1, end: 1.4, text: "okay" }, { start: 2.4, end: 2.6, text: "so" }, { start: 3.2, end: 3.6, text: "next" }];
    const sound = [[.6, 1.4], [2.4, 2.6], [3.2, 3.6]];
    const reading = (breathEnd: number, next = 2.4) => {
      const at = (t: number) => sound.some(([a, b]) => a! <= t && t < b! && (a !== 2.4 || t >= next)) || (t >= next && t < 2.6) ? .12 : t >= 1.5 && t < breathEnd ? .005 : .0004;
      const rms = Array.from({ length: 250 }, (_, i) => at(i / 50));
      return joinEvidence(said.map(w => w.text === "so" ? { ...w, start: next } : w), { from: 0, to: 5, peaks: rms, rms,
        speechActivity: [{ start: .6, end: 1.72 }, { start: next, end: 2.62 }, { start: 3.2, end: 3.62 }] })!;
    };
    const edges = reading(1.7);
    // What the quiet is stays as it was; the breath it holds is a measurement beside it.
    expect(edges.quiet.find(q => q.start < 2 && q.end > 1.5)).toEqual({ start: expect.closeTo(1.4), end: expect.closeTo(2.4) });
    expect(edges.breaths).toEqual([{ start: expect.closeTo(1.5), end: expect.closeTo(1.7), db: -46 }]);
    const measured = "A breath follows “okay”: 0.20 s at up to -46 dBFS (28 dB under the word), in no word; the cut starts ";
    // By default the start is padded from where the room came back, before the breath, as it always was.
    const cut = wordCutRange(said, 2, 2, () => edges);
    expect(cut.start).toBeCloseTo(1.4 + AIR_AFTER_SPEECH);
    expect(cut.breath).toBe(measured + "before it (breath cut).");
    // Kept, it is padded into the quiet after the breath, and the breath plays; the end doesn't move.
    const kept = wordCutRange(said, 2, 2, () => edges, undefined, undefined, undefined, "keep");
    expect(kept.start).toBeCloseTo(1.7 + AIR_AFTER_SPEECH);
    expect(kept.room.start).toEqual({ start: expect.closeTo(1.73), end: expect.closeTo(2.37) });
    expect(kept.end).toBeCloseTo(cut.end);
    expect(kept.breath).toBe(measured + "after it, so it plays (breath keep).");
    // A longer pause asked for puts the default start partway into the breath, and the note says how far.
    const paused = wordCutRange(said, 2, 2, () => edges, .2);
    expect(paused.start).toBeCloseTo(1.55);
    expect(paused.breath).toBe(measured + "0.05 s into it, so that much of it plays (breath cut).");
    expect(wordCutRange(said, 2, 2, () => edges, .2, undefined, undefined, "keep").start).toBeCloseTo(1.85);
    // With too little quiet after the breath to start a cut in, the start stays before it, and the note says why.
    const short = reading(1.7, 1.74);
    const tight = said.map(w => w.text === "so" ? { ...w, start: 1.74 } : w);
    const cramped = wordCutRange(tight, 2, 2, () => short, undefined, undefined, undefined, "keep");
    expect(cramped.start).toBeCloseTo(wordCutRange(tight, 2, 2, () => short).start);
    expect(cramped.start).toBeLessThan(1.5);
    expect(cramped.breath).toBe(measured + "before it, since the quiet after it is too short to start a cut in (breath keep).");
  });

  it("keeps a breath between two stretches of room tone, with no quiet run, when asked, and names it either way", () => {
    // “simulation.”, the room for three frames, a breath at -50 dBFS, the room again, and “I” at 1.66 s, the detector on
    // throughout: no quiet run, and each room too short to be a pause. The start is in the room nearest the word.
    const said = [{ start: 1, end: 1.4, text: "simulation." }, { start: 1.66, end: 1.8, text: "I" }, { start: 1.8, end: 2.1, text: "thought" }, { start: 3, end: 3.4, text: "test" }];
    const sound = [[1, 1.4], [1.66, 2.1], [3, 3.4]];
    const rms = Array.from({ length: 250 }, (_, i) => sound.some(([a, b]) => a! <= i/50 && i/50 < b!) ? .12 : i/50 >= 1.46 && i/50 < 1.58 ? .003 : i/50 >= 1.4 && i/50 < 1.66 ? .0008 : .0004);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2.12 }, { start: 3, end: 3.42 }] })!;
    const measured = "A breath follows “simulation”: 0.12 s at up to -50 dBFS (32 dB under the word), in no word; the cut starts ";
    const cut = wordCutRange(said, 1, 2, () => edges);
    expect(cut.dips).toEqual(["No pause between “simulation” and “I”: the start is at the lowest level between them (-62 dBFS)."]);
    expect(cut.start).toBeCloseTo(1.43);
    expect(cut.room.start).toEqual({ start: expect.closeTo(1.4), end: expect.closeTo(1.46) });
    expect(cut.breath).toBe(measured + "before it (breath cut).");
    // Kept, the start is in the middle of the room after the breath, as it is in any stretch at room tone.
    const kept = wordCutRange(said, 1, 2, () => edges, undefined, undefined, undefined, "keep");
    expect(kept.start).toBeCloseTo(1.62);
    expect(kept.room.start).toEqual({ start: expect.closeTo(1.58), end: expect.closeTo(1.66) });
    expect(kept.end).toBeCloseTo(cut.end);
    expect(kept.breath).toBe(measured + "after it, so it plays (breath keep).");
    expect([cut.problems, kept.problems]).toEqual([[], []]);
  });

  it("cuts after an intake breath before the incoming word by default, before it when asked to keep it, and protects soft onsets", () => {
    // Quiet from 1.6 s, an intake breath at 2.40–2.54 s (-42 dBFS) with the detector already on, 80 ms of room tone
    // back to 2.62 s, then “which” at 2.62 s: the breath folds into the quiet and is cut by default, or kept on request.
    const said = [{ start: .6, end: 1.0, text: "now" }, { start: 1.2, end: 1.6, text: "first" }, { start: 2.62, end: 2.9, text: "which" }];
    const at = (t: number) => ((t >= .6 && t < 1.0) || (t >= 1.2 && t < 1.6) || (t >= 2.62 && t < 2.9)) ? .12
      : (t >= 2.40 && t < 2.54) ? .008 : .0006;
    const rms = Array.from({ length: 200 }, (_, i) => at(i / 50));
    const edges = joinEvidence(said, { from: 0, to: 4, peaks: rms, rms,
      speechActivity: [{ start: .6, end: 1.62 }, { start: 2.38, end: 2.92 }] })!;
    expect(edges.quiet.find(q => q.start < 2 && q.end > 2.5)).toEqual({ start: expect.closeTo(1.6), end: expect.closeTo(2.62) });
    expect(edges.breaths).toEqual([{ start: expect.closeTo(2.40), end: expect.closeTo(2.54), db: -42, side: "before" }]);
    const measured = "A breath precedes “which”: 0.14 s at up to -42 dBFS (24 dB under the word), in no word; the cut ends ";
    const cut = wordCutRange(said, 1, 1, () => edges);
    expect(cut.end).toBeCloseTo(2.62 - AIR_BEFORE_SPEECH);
    expect(cut.breath).toBe(measured + "after it (breath cut).");
    // Even with a tight voiceIn < quietMargin, breath: "cut" and "keep" still honor the incoming breath.
    const tight = wordCutRange(said, 1, 1, () => edges, undefined, undefined, .02, "cut");
    expect(tight.end).toBeCloseTo(2.60);
    expect(tight.breath).toBe(measured + "after it (breath cut).");
    const kept = wordCutRange(said, 1, 1, () => edges, undefined, undefined, undefined, "keep");
    expect(kept.end).toBeCloseTo(2.40 - AIR_BEFORE_SPEECH);
    expect(kept.breath).toBe(measured + "before it, so it plays (breath keep).");
    // A soft word-initial consonant rising straight into speech with no return to room tone stays untouched.
    const softRms = Array.from({ length: 200 }, (_, i) => {
      const t = i / 50;
      if ((t >= .6 && t < 1.0) || (t >= 1.2 && t < 1.6) || (t >= 2.62 && t < 2.9)) return .12;
      return t >= 2.50 && t < 2.62 ? .005 : .0006;
    });
    const soft = joinEvidence(said, { from: 0, to: 4, peaks: softRms, rms: softRms,
      speechActivity: [{ start: .6, end: 1.62 }, { start: 2.50, end: 2.92 }] })!;
    expect(soft.breaths).toBeUndefined();
    expect(soft.quiet.find(q => q.start > 1.5 && q.start < 2)!.end).toBeCloseTo(2.50);
    // Only 20 ms of room tone after a breath is too narrow to pad back by quietMargin without landing on the breath.
    const narrowRms = Array.from({ length: 200 }, (_, i) => {
      const t = i / 50;
      if ((t >= .6 && t < 1.0) || (t >= 1.2 && t < 1.6) || (t >= 2.62 && t < 2.9)) return .12;
      return t >= 2.46 && t < 2.60 ? .008 : .0006;
    });
    const narrow = joinEvidence(said, { from: 0, to: 4, peaks: narrowRms, rms: narrowRms,
      speechActivity: [{ start: .6, end: 1.62 }, { start: 2.44, end: 2.92 }] })!;
    expect(narrow.breaths).toBeUndefined();
    expect(narrow.quiet.find(q => q.start > 1.5 && q.start < 2)!.end).toBeCloseTo(2.46);
    // A breath, room tone, then a soft “s”/“f”/“h” that starts before the transcript's word timing: the fold stops at the
    // room tone, so the cut's end stays clear of the consonant even though no word covers it yet.
    const hissRms = Array.from({ length: 200 }, (_, i) => {
      const t = i / 50;
      if ((t >= .6 && t < 1.0) || (t >= 1.2 && t < 1.6) || (t >= 2.62 && t < 2.9)) return .12;
      return (t >= 2.24 && t < 2.36) ? .008 : (t >= 2.50 && t < 2.62) ? .004 : .0006;
    });
    const hiss = joinEvidence(said, { from: 0, to: 4, peaks: hissRms, rms: hissRms,
      speechActivity: [{ start: .6, end: 1.62 }, { start: 2.22, end: 2.92 }] })!;
    expect(hiss.quiet.find(q => q.start > 1.5 && q.start < 2)!.end).toBeCloseTo(2.50);
    expect(hiss.breaths).toEqual([{ start: expect.closeTo(2.24), end: expect.closeTo(2.36), db: -42, side: "before" }]);
    expect(wordCutRange(said, 1, 1, () => hiss).end).toBeLessThanOrEqual(2.50);
  });

  it("doesn't take a stop inside the kept word, which sounds on after it, for where the words part", () => {
    // “subscription” runs into “I” with no pause. The stop before its last syllable falls to -52 dBFS at 1.2 s, and the
    // word sounds at full level for 0.36 s after it: an edge there takes off “-tion”.
    const said = [{ start: 1, end: 1.6, text: "subscription." }, { start: 1.6, end: 1.75, text: "I" }, { start: 1.75, end: 2.3, text: "downloaded" }, { start: 3, end: 3.4, text: "the" }];
    const rms = Array.from({ length: 250 }, (_, i) => i/50 >= 1.2 && i/50 < 1.24 ? .0025 : (i/50 >= 1 && i/50 < 2.3) || (i/50 >= 3 && i/50 < 3.4) ? .12 : .0004);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2.32 }, { start: 3, end: 3.42 }] })!;
    expect(wordCutRange(said, 1, 2, () => edges).start).toBeCloseTo(1.6, 2);
  });

  it("starts the quiet after a word where its sound is back at room level, with the breath after it in the pause", () => {
    // “finish” sounds to 1.44 s. The room, then a breath 20 dB under the voice to 1.66 s, with the detector on through
    // it, then quiet until “first” at 1.8 s. Later, a soft sound in the quiet between “first” and “next”, after no word.
    const rms = Array.from({ length: 500 }, (_, i) => voice.some(v => v.start <= i/100 && i/100 < v.end) ? .12
      : (i >= 146 && i < 154) || (i >= 156 && i < 166) ? .006 : i >= 260 && i < 270 ? .006 : .0004);
    const heard = [{ start: .98, end: 1.7 }, ...voice.slice(1)];
    const evidence = (said: typeof words) => joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: heard })!;
    const breath = evidence(words);
    expect(breath.quiet[1]).toEqual({ start: expect.closeTo(1.44), end: expect.closeTo(1.8) });
    // Without the words, the quiet waits for the breath and the detector to end.
    expect(evidence([]).quiet[1]).toEqual({ start: expect.closeTo(1.7), end: expect.closeTo(1.8) });
    // A soft sound between two silences that no word or speech comes before stays sound: it may be a word nobody timed.
    expect(breath.quiet.slice(2, 4)).toEqual([{ start: expect.closeTo(2.26), end: expect.closeTo(2.6) }, { start: expect.closeTo(2.7), end: expect.closeTo(3.4) }]);
    // Every way of asking for the cut puts its start before the breath: by words, by the pause, and in seconds.
    const pace = { after: .04, before: .05 };
    expect(wordCutRange(words, 1, 1, () => breath, undefined, pace).start).toBeCloseTo(1.48);
    expect(pauseCutRange(words[0]!, words[1]!, () => breath, .1, pace, .03).start).toBeCloseTo(1.47);
    const { p, tl } = fixture();
    expect(checkDialogueJoin(tl, p, { start: 1.5, end: 3.3 }, [{ ...page, edges: breath }], undefined, pace)).toMatchObject({ status: "unchanged", start: 1.5 });
  });

  it("resolves a word range to padded edges in the measured gaps beside it", () => {
    const at = () => page.edges;
    // Remove “first”: kept “finish” ends at 1.44 by the recording, “next” resumes at 3.4.
    const cut = wordCutRange(words, 1, 1, at);
    expect(cut.problems).toEqual([]);
    expect(cut.text).toBe("first");
    expect(cut.start).toBeCloseTo(1.44 + AIR_AFTER_SPEECH);
    expect(cut.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
    // The agent can say how long the join's pause plays instead: 0.3 s, all but the air before the voice on the outgoing word's side.
    const roomy = wordCutRange(words, 1, 1, at, .3);
    expect(roomy.start).toBeCloseTo(1.44 + .25);
    expect(roomy.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
    // And how soon the voice comes in after the cut: the rest of the pause plays before it.
    const prompt = wordCutRange(words, 1, 1, at, .3, undefined, .03), held = wordCutRange(words, 1, 1, at, .3, undefined, .12);
    expect([prompt.start, prompt.end]).toEqual([expect.closeTo(1.44 + .27), expect.closeTo(3.4 - .03)]);
    expect([held.start, held.end]).toEqual([expect.closeTo(1.44 + .18), expect.closeTo(3.4 - .12)]);
    // Given alone, it changes that side only.
    const alone = wordCutRange(words, 1, 1, at, undefined, undefined, .12);
    expect([alone.start, alone.end]).toEqual([expect.closeTo(1.44 + AIR_AFTER_SPEECH), expect.closeTo(3.4 - .12)]);
    // A pause shorter than twice the air before the voice is halved.
    expect(splitLeave(.06)).toEqual({ after: .03, before: .03 });
    // A voiceIn takes all but the pace's air after the last word: 0.05 s by default.
    expect(splitLeave(.4, undefined, .3)).toEqual({ after: expect.closeTo(.1), before: .3 });
    // A voiceIn the model gives takes the rest of a longer pause once the last word has the pace's air after it.
    expect(splitLeave(.6, { after: .05, before: .05 }, .55)).toEqual({ after: expect.closeTo(.05), before: expect.closeTo(.55) });
    expect(splitLeave(.6, { after: .05, before: .05 }, .7)).toEqual({ after: expect.closeTo(.05), before: expect.closeTo(.55) });
    expect(splitLeave(.065, { after: .05, before: .05 }, .065)).toEqual({ after: .0325, before: .0325 });
    // Without a kept neighbor the cut runs to the start or end of the material.
    expect(wordCutRange(words, 0, 0, at).start).toBe(0);
    expect(wordCutRange(words, 2, 2, at).end).toBe(Infinity);
    // No measured silence: the edge falls back to the word timings and says so.
    const deaf = wordCutRange(words, 1, 1, () => ({ ...page.edges!, quiet: [], valleys: [], levels: undefined }));
    expect(deaf.problems).toHaveLength(2);
    // A stray word with a gap before it and none after: “With” runs straight into “the”. Both edges used to find
    // that one gap and the range came out empty. The gap is the start's; the end goes where the transcript parts the
    // two words, which run together, and says so.
    const run = [{ start: 9.5, end: 9.7, text: "good." }, { start: 10.0, end: 10.28, text: "With" }, { start: 10.28, end: 10.5, text: "the" }];
    const stray = wordCutRange(run, 1, 1, () => ({ ...page.edges!, quiet: [{ start: 9.72, end: 9.98 }], valleys: [] }));
    expect(stray.start).toBeGreaterThan(9.72);
    expect(stray.start).toBeLessThan(9.98);
    expect(stray.end).toBeCloseTo(10.28);
    expect(stray.problems).toEqual([]);
    expect(stray.dips).toEqual(["No pause or low point between “With” and “the”: they run together, and the end is where the transcript parts them."]);
    expect(deaf.problems[0]).toMatch(/No measured silence between “finish” and “first”/);
    expect(deaf.start).toBeCloseTo((1.38 + 1.8) / 2);
  });
  it("places a word cut outside the utterances the scan resolves inside a stretched word", () => {
    const saved = [{ text: "turn", start: .6, end: 1 }, { text: "Right,", start: 1, end: 2.2 }, { text: "here.", start: 2.2, end: 2.8 }];
    const scan = [saved[0]!, { text: "right", start: 1.02, end: 1.16 }, { text: "right", start: 2, end: 2.18 }, saved[2]!];
    // No full pause on either outside edge. The tempting quiet run between the two sayings would keep one.
    const levels = Array.from({ length: 150 }, (_, i) => i === 49 || i === 110 || (i >= 59 && i < 100) ? .0001 : .1);
    const edges = joinEvidence(scan, { from: 0, to: 3, rms: levels, peaks: levels, speechActivity: [{ start: .6, end: 2.8 }] });
    const removed = wordCutRange(saved, 1, 1, () => edges);
    expect(removed.start).toBeCloseTo(.99);
    expect(removed.end).toBeCloseTo(2.21);
    expect(removed.dips).toHaveLength(2);
    expect(removed.problems).toHaveLength(1); // Two dips without a pause still require audition.
  });
  it("places a word range beside the kept words when a pause is longer than the page read at its middle", () => {
    // One page of levels over `from`–`to`, loud where `voiced` says and room tone elsewhere.
    const read = (from: number, to: number, voiced: Array<{ start: number; end: number }>): JoinPage => {
      const level = Array.from({ length: Math.round((to - from) * 50) }, (_, i) => voiced.some(v => v.start <= from + (i + .5) / 50 && from + (i + .5) / 50 < v.end) ? .12 : .001);
      return { mediaId: "mic", start: from, end: to, edges: joinEvidence([], { from, to, peaks: level, rms: level, speechActivity: voiced }) };
    };
    // The page with the most around an instant, as a word reference picks it.
    const at = (pages: JoinPage[]) => (t: number) => pages.filter(p => p.start <= t && p.end >= t)
      .sort((a, b) => Math.min(t - b.start, b.end - t) - Math.min(t - a.start, a.end - t))[0]?.edges;
    // Eight seconds of silence either side of “two three”. Without a scan Scarlet reads five seconds around the middle
    // of each gap, and neither reading reaches the kept word: each shows the pause from its own first moment to its last.
    const spoken = [{ start: 1, end: 1.4, text: "one" }, { start: 9.4, end: 9.8, text: "two" }, { start: 10.2, end: 10.6, text: "three" }, { start: 18.6, end: 19, text: "four" }];
    const middles = [read(3, 8, spoken), read(12, 17, spoken)];
    // With a reading at each kept word's edge too, the cut takes both pauses down to the air beside “one” and “four”.
    const cut = wordCutRange(spoken, 1, 2, at([...middles, read(0, 4, spoken), read(16, 21, spoken)]));
    expect(cut.problems).toEqual([]);
    expect(cut.start).toBeCloseTo(1.4 + AIR_AFTER_SPEECH);
    expect(cut.end).toBeCloseTo(18.6 - AIR_BEFORE_SPEECH);
    // With nothing read there, the edges stay where the middle readings put them.
    const unread = wordCutRange(spoken, 1, 2, at(middles));
    expect(unread.start).toBeCloseTo(3 + AIR_AFTER_SPEECH);
    expect(unread.end).toBeCloseTo(17 - AIR_BEFORE_SPEECH);
    // A stray word after such a pause: “With” runs straight into “the”, so both its edges find the pause before it.
    // That pause is still the start's, now placed beside “good.”, and the end is where the transcript parts “With” and “the”.
    const run = [{ start: 1, end: 1.4, text: "good." }, { start: 7, end: 7.28, text: "With" }, { start: 7.28, end: 7.5, text: "the" }];
    const sounding = [{ start: 1, end: 1.4 }, { start: 7, end: 7.5 }];
    const stray = wordCutRange(run, 1, 1, at([read(3, 8, sounding), read(0, 4, sounding)]));
    expect(stray.start).toBeCloseTo(1.4 + AIR_AFTER_SPEECH);
    expect(stray.end).toBeCloseTo(7.28);
    expect(stray.problems).toEqual([]);
    expect(stray.dips).toEqual(["No pause or low point between “With” and “the”: they run together, and the end is where the transcript parts them."]);
    // A gap the middle reading shows from word to word is placed from that reading alone, as before. Here another page
    // has more around the end of “finish” and hears its voice run on to 1.5 s, where the middle's hears it stop at 1.44 s.
    const middle = read(1, 5, voice), beside = read(0, 2, [{ start: .98, end: 1.5 }, voice[1]!]);
    expect([at([beside, middle])(1.38), at([beside, middle])(1.59)]).toEqual([beside.edges, middle.edges]);
    const short = wordCutRange(words, 1, 1, at([beside, middle]));
    expect(short.start).toBeCloseTo(1.44 + AIR_AFTER_SPEECH);
    expect(short.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH);
  });
});

// A recording is read on the audio track chosen for it. A clip can play another (`audioTrack`, as the camera sync sets), and
// was judged by the one that was read: under a guest's microphone, quiet to cut wherever the host's was.
describe("a clip that plays another audio track than its recording is read on", () => {
  type Track = AudioTrackSelection | undefined;
  const pause = { start: 2.5, end: 3.2 };
  /** What the check says of `range` where the mic's clip plays `plays`, its recording has `tracks` tracks and is read on `read`. */
  const check = (plays: Track, read: Track, tracks = 2, range: TimeRange = pause) => {
    const { p, tl } = fixture();
    Object.assign(p.media[0]!, { audioTrack: read, ...(tracks > 1 && { audioStreams: Array.from({ length: tracks }, (_, index) => ({ index })) }) });
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { audioTrack: plays })];
    return { p, tl, join: checkDialogueJoin(tl, p, range, [page]) };
  };

  it.each<[Track, Track]>([[1, undefined], ["all", undefined], [0, 1], ["all", 1]])("measures nothing where it plays %j and %j was read", (plays, read) => {
    const { p, tl, join } = check(plays, read);
    expect(join).toMatchObject({ ...pause, status: "review", unmeasured: true });
    expect(join.reason).toContain(`This version plays audioTrack ${JSON.stringify(plays)} of mic here, and its words and quiet are read from audioTrack ${read ?? 0}`);
    expect(joinAudio(tl, p, pause, [page])).toEqual([]);
    // Every track together still plays the words that were read.
    expect(checkResumeQuote(tl, p, pause.end, [page], "next")).toBe(plays === "all" ? "matches" : "unverified");
  });

  it.each<[Track, Track, number?]>([[undefined, undefined], [undefined, 1], [undefined, "all"], [0, undefined], [1, 1], ["all", "all"],
    // The mix has every track in it, a file with one track plays it whichever is asked for, and a number past the last is the last.
    [0, "all"], [1, "all"], ["all", undefined, 1], [5, 1]])("measures it as before where it plays %j and %j was read", (plays, read, tracks) => {
    const { p, tl } = fixture();
    for (const range of [pause, { start: 1.4, end: 2.8 }, { start: 2.5, end: 3.6 }])
      expect(check(plays, read, tracks, range).join).toEqual(checkDialogueJoin(tl, p, range, [page]));
  });

  it("says how to have it read, and what to do where the file has one track after all", () => {
    expect(check(1, undefined).join.reason).toContain('choose 1 or "all" for the recording (media_manage set_audio_track)');
    expect(check(1, undefined).join.reason).not.toContain("updateClip");
    expect(check("all", undefined).join.reason).toContain('says whether someone else is talking at this edge. To have it read, choose "all" for the recording');
    // A file with one track is stored without a list of them. No other can be chosen for it, and the video plays the one it has.
    expect(check(1, undefined, 1).join.reason).toContain("If its file has one audio track, that one plays here and no other can be chosen: set this clip's audioTrack to 0 instead (timeline_propose updateClip).");
    const { p, tl } = fixture();
    expect(check(0, undefined, 1).join).toEqual(checkDialogueJoin(tl, p, pause, [page]));
  });

  it("goes by the microphone that was read where a guest's that wasn't plays too, and says so", () => {
    const { p, tl } = fixture(), silence = Array<number>(250).fill(.001);
    const alone = (range: TimeRange) => checkDialogueJoin(tl, p, range, [page]);
    // Inside “next”, and a few frames inside the tail of “finish”: held, and placed, as with nobody else there.
    const ranges = [{ start: 2.5, end: 3.6 }, { start: 1.4, end: 2.8 }], before = ranges.map(alone);
    Object.assign(p.media[1]!, { audioStreams: [{ index: 0 }, { index: 1 }] });
    tl.tracks[0]!.clips = [makeMediaClip("guest", 0, 5, 0, { audioTrack: 1 })];
    // The guest's own track 0 is the host again from across the room, or nothing at all.
    const pages = [page, { mediaId: "guest", start: 0, end: 5, edges: joinEvidence([], { from: 0, to: 5, peaks: silence, rms: silence, speechActivity: [] }) }];
    ranges.forEach((range, i) => {
      const { reason, ...placed } = before[i]!, join = checkDialogueJoin(tl, p, range, pages);
      expect(join).toMatchObject(placed);
      expect(join.reason).toContain("This version plays audioTrack 1 of guest here");
      expect(join.unmeasured).toBeUndefined();
    });
    // Where the host is quiet nothing says the guest is, so an edge is not moved through that quiet for its pause either.
    const quiet = checkDialogueJoin(tl, p, pause, pages, undefined, undefined, { after: .1, before: .05, unasked: true });
    expect(quiet).toMatchObject({ ...pause, status: "review", unmeasured: true });
  });

  it("holds or moves an edge inside a word of the track that was read where every track plays, whatever the others hold", () => {
    // Inside “next”, a few frames inside the tail of “finish”, inside “first” and inside “next”, and through words said in one breath.
    for (const range of [{ start: 2.5, end: 3.6 }, { start: 1.4, end: 2.8 }, { start: 1.9, end: 3.6 }]) {
      const { reason, ...alone } = check(undefined, undefined, 2, range).join, { join } = check("all", undefined, 2, range);
      expect(join).toMatchObject(alone);
      expect(join.reason).toContain('This version plays audioTrack "all" of mic here');
      expect(join.unmeasured).toBeUndefined();
    }
    const said = ["this", "game", "let", "me", "throw", "them"].map((text, i) => ({ text, start: 1 + i * .5, end: 1.5 + i * .5 }));
    const rms = Array.from({ length: 250 }, (_, i) => i >= 50 && i < 200 ? .12 : .001), talk = [{ start: 1, end: 4 }];
    const breath: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const { p, tl } = check("all", undefined);
    expect(checkDialogueJoin(tl, p, { start: 1.75, end: 3.25 }, [breath])).toMatchObject({ status: "review", inSound: ["start", "end"], inWord: ["start", "end"] });
  });

  it("moves an edge out of a word no further than the quiet beside it where a track nobody read plays too", () => {
    const { p, tl } = fixture(), range = { start: 3.43, end: 4.5 };
    // Just inside “next”: with nobody else there the start goes back through the pause before it, and takes most of it out.
    const alone = checkDialogueJoin(tl, p, range, [page]);
    expect(alone.start).toBeLessThan(3);
    Object.assign(p.media[1]!, { audioStreams: [{ index: 0 }, { index: 1 }] });
    tl.tracks[0]!.clips = [makeMediaClip("guest", 0, 5, 0, { audioTrack: 1 })];
    for (const join of [checkDialogueJoin(tl, p, range, [page]), check("all", undefined, 2, range).join]) {
      expect(join.start).toBeLessThan(3.4);
      expect(join.start).toBeGreaterThan(3.3);
      expect(join.reason).toContain("so nothing measured says whether");
    }
  });
});

describe("noisy rooms with room tone above -40 dBFS", () => {
  it("places pause cuts, inter-word dips, and edge-sound checks relative to a -34 dBFS room floor", () => {
    // Simulated noisy room (HVAC / street rumble at -34 dBFS, RMS ~0.02, peaks ~0.07) with clear speech at -16 dBFS.
    const noisyRms = Array.from({ length: 250 }, (_, i) => {
      const t = i / 50;
      return voice.some(v => v.start <= t && t < v.end) ? .16 : .02 * (1 + .15 * Math.sin(i * 1.7));
    });
    const noisyPeaks = noisyRms.map(v => v * 3.2);
    const noisyPage: JoinPage = {
      mediaId: "mic",
      start: 0,
      end: 5,
      edges: joinEvidence(words, { from: 0, to: 5, peaks: noisyPeaks, rms: noisyRms, speechActivity: voice }),
    };
    expect(noisyPage.edges!.quiet.length).toBeGreaterThanOrEqual(2);
    const { p, tl } = fixture();

    // Pause cut in the noisy room succeeds cleanly without being held as "in sound".
    const cut = wordCutRange(words, 1, 1, () => noisyPage.edges);
    expect(cut.problems).toEqual([]);
    expect(cut.start).toBeCloseTo(1.44 + AIR_AFTER_SPEECH, 1);
    expect(cut.end).toBeCloseTo(3.4 - AIR_BEFORE_SPEECH, 1);
    expect(checkDialogueJoin(tl, p, { start: cut.start, end: cut.end }, [noisyPage])).toMatchObject({ status: "unchanged" });

    // Pure -34 dBFS room noise beside the edge is NOT reported as speaking-level sound.
    expect(soundBesideEdge([noisyPage], "mic", 0, 1.5, "out", .1)).toBeUndefined();
    // Actual -16 dBFS speech right after the edge IS still caught.
    expect(soundBesideEdge([noisyPage], "mic", 0, 1.76, "out", .1)).toBeCloseTo(.04, 2);

    // Inter-word dip down to the -34 dBFS room floor between words said in one breath still snaps cleanly.
    const runOn = [
      { start: 1, end: 1.3, text: "this" },
      { start: 1.3, end: 1.56, text: "game" },
      { start: 1.56, end: 1.7, text: "let" },
      { start: 1.7, end: 1.8, text: "me" },
      { start: 1.8, end: 2.1, text: "throw" },
      { start: 2.1, end: 2.4, text: "them" },
      { start: 3.6, end: 3.9, text: "next" },
    ];
    const talk = [{ start: 1, end: 2.4 }, { start: 3.6, end: 3.9 }];
    const dipRms = Array.from({ length: 500 }, (_, i) => {
      if (i >= 149 && i <= 151) return .021; // -33.6 dBFS dip down to the noisy room floor
      const t = i / 100;
      return talk.some(v => v.start <= t && t < v.end) ? .16 : .02;
    });
    const dipPage: JoinPage = {
      mediaId: "mic",
      start: 0,
      end: 5,
      edges: joinEvidence(runOn, { from: 0, to: 5, peaks: dipRms.map(v => v * 3), rms: dipRms, speechActivity: talk }),
    };
    const snapped = checkDialogueJoin(tl, p, { start: 1.57, end: 3.5 }, [dipPage]);
    expect(snapped).toMatchObject({ status: "snapped", start: 1.5, end: 3.5 });
  });
});

describe("a restart that begins on the word the first take broke off after", () => {
  // “there was a time where would … where you would occasionally see”, with the levels of the recording it came from
  // in 20 ms steps: “time” runs into the first “where” through its “m” (-37 dBFS), and the second “where” starts out of
  // a pause. An edge at that trough played “time” clipped; one 0.05 s later played clean (2026-11-17).
  const first = [-45.4, -51.4, -53.1, -47.7, -45.4, -43, -42, -32.7, -30.4, -29.2, -28.1, -27.5, -29.2, -37.2, -36.7, -37, -35.6, -33.3, -33.7, -37.9, -40.9, -40.4,
    -39.1, -38.5, -38.1, -39.4, -39.9, -38.9, -37.9, -36.6, -36.4, -42.7, -42.8, -45, -51.2, -58.4, -64.8, -66.6, -60.9, -66.7, -67.6, -71, -73.7];
  const second = [-74.6, -44.4, -37.4, -33.7, -31.9, -32.4, -36.7, -39.5, -40.3, -41.7, -42.3, -40.7];
  const page = (again = "where"): JoinPage => {
    // The recording from 770.5 s: the first table starts at 771.40 s (0.9 here), the second at 772.86 s (2.36).
    const db = Array.from({ length: 250 }, (_, i) => {
      const t = i * .02;
      if (t >= .9 - 1e-9 && i - 45 < first.length) return first[i - 45]!;
      if (i >= 118 && i - 118 < second.length) return second[i - 118]!;
      return (t >= .4 && t < .9) || (i >= 130 && t < 3.3) ? -36 : -70;
    });
    const rms = db.map(v => 10 ** (v / 20));
    const said = [{ start: .62, end: .76, text: "there" }, { start: .76, end: .9, text: "was" }, { start: .9, end: .98, text: "a" }, { start: .98, end: 1.22, text: "time" },
      { start: 1.22, end: 1.42, text: "where" }, { start: 1.42, end: 1.62, text: "would" }, { start: 2.34, end: 2.54, text: again }, { start: 2.54, end: 2.7, text: "you" },
      { start: 2.8, end: 3.3, text: "would" }];
    return { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .4, end: 1.64 }, { start: 2.38, end: 3.3 }] }) };
  };

  it("offers a start where the first delivery begins, matched to the second on their sound", () => {
    const { p, tl } = fixture();
    // The words “where would”, by their timings, which sit 20 ms late: no quiet to start in.
    const held = checkDialogueJoin(tl, p, { start: 1.22, end: 2.34 }, [page()]);
    expect(held.status).toBe("review");
    // The second “where” sounds from 2.40 s and the two match 1.20 s apart, so the first begins at 1.20 s: the cut
    // starts on the frame nearest it, with no margin added.
    expect(held.sameWordJoin).toMatchObject({ start: expect.closeTo(36 / 30, 5), end: 2.34, word: "where" });
    expect(held.sameWordJoin!.takesFirst).toBeUndefined();
    // What was measured, and that unsureJoins and the model's review decide: not that the join is the editor's alone.
    expect(held.sameWordJoin!.reason).toContain("Nothing Scarlet measures says how the join plays");
    expect(held.sameWordJoin!.reason).toContain("applies as placed with unsureJoins cut and otherwise waits in review, where cut, ask or keep is your call");
  });

  it("names the kept words a range leaves playing twice, which a cut from the matched start takes out", () => {
    const { p, tl } = fixture();
    // The range starts after the first “where” and ends before the second: “a time where ‖ where you would”.
    const twice = checkDialogueJoin(tl, p, { start: 1.43, end: 2.37 }, [page()]);
    expect(twice.sameWordJoin).toMatchObject({ start: expect.closeTo(36 / 30, 5), word: "where", takesFirst: "where" });
    expect(twice.sameWordJoin!.reason).toContain("also takes out the first “where”, which this range leaves playing twice");
  });

  it("holds a cut saved there like any join Scarlet can't place cleanly, with no word clipped", () => {
    const { p, tl } = fixture();
    const placed = checkDialogueJoin(tl, p, { start: 36 / 30, end: 2.34 }, [page()]);
    expect(placed).toMatchObject({ status: "review", sameWord: "where", start: expect.closeTo(36 / 30, 5), end: 2.34 });
    expect(placed.inWord).toBeUndefined();
    expect(placed.reason).toContain("its start was found by matching the two “where”s on their sound. No kept word is cut as measured.");
    expect(placed.reason).not.toContain("the editor hears it");
  });

  it("offers nothing when the take resumes on another word", () => {
    const { p, tl } = fixture();
    expect(checkDialogueJoin(tl, p, { start: 1.22, end: 2.34 }, [page("when")]).sameWordJoin).toBeUndefined();
  });

  it("ends the cut on the second delivery when the take before runs into it with no pause", () => {
    const { p, tl } = fixture();
    // “… a time where would everything. Where you would …”: no pause before the retake. “everything” ends soft, under
    // speaking level, after the dip of its “th” at 2.12 s, and runs into the second “where”, which sounds from 2.40 s.
    // A range that ends in that dip leaves “-thing” playing before the retake.
    const runsIn = (again = 2.34): JoinPage => {
      const quietBefore = page();
      const levels = quietBefore.edges!.levels!;
      const db = levels.db.map((v, i) => i >= 82 && i < 106 ? -34 : i === 106 || i === 107 ? -57 : i >= 108 && i < 120 ? [-44, -43, -45, -48, -49, -48, -48, -46, -47, -46, -45, -43][i - 108]! : v);
      const rms = db.map(v => 10 ** (v / 20));
      const said = [...quietBefore.edges!.words.filter(w => w.start < 1.6).map(({ start, end, text }) => ({ start, end, text })),
        { start: 1.62, end: again, text: "everything." }, { start: again, end: 2.54, text: "where" }, { start: 2.54, end: 2.7, text: "you" }, { start: 2.8, end: 3.3, text: "would" }];
      return { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .4, end: 3.3 }] }) };
    };
    const held = checkDialogueJoin(tl, p, { start: 1.22, end: 2.13 }, [runsIn()]);
    // The second “where” sounds from 2.40 s and the transcript starts it at 2.34 s: the cut ends on the frame before the
    // earlier of the two, so nothing counted as the delivery that stays is cut.
    expect(held.sameWordJoin).toMatchObject({ start: expect.closeTo(36 / 30, 5), end: expect.closeTo(70 / 30, 5), word: "where", endMoved: expect.closeTo(.203, 3) });
    expect(held.sameWordJoin!.end).toBeLessThanOrEqual(2.34);
    expect(held.sameWordJoin!.reason).toContain("The take before runs into the second “where” with no pause, and the range's own end left 0.20 s of it still sounding, so the cut ends where that “where” begins.");
    // Sent again there, it is held where Scarlet put it, and says the same.
    const placed = checkDialogueJoin(tl, p, { start: 36 / 30, end: 2.13 }, [runsIn()]);
    expect(placed).toMatchObject({ status: "review", sameWord: "where", start: expect.closeTo(36 / 30, 5), end: expect.closeTo(70 / 30, 5) });
    expect(placed.reason).toContain("so the cut ends where that “where” begins. No kept word is cut as measured.");
    // A cut that keeps the end it was given plays the end of “everything” before the retake. One that ends there doesn't.
    expect(placed.clipsAsGiven).toEqual(["“everything”"]);
    const there = checkDialogueJoin(tl, p, { start: 36 / 30, end: 70 / 30 }, [runsIn()]);
    expect(there).toMatchObject({ sameWord: "where", end: expect.closeTo(70 / 30, 5) });
    expect(there.clipsAsGiven).toBeUndefined();
    // A save puts an end on a frame, up to one earlier. An end that needs no move as given cuts into nothing there either.
    p.settings.fps = 25;
    const near = checkDialogueJoin(tl, p, { start: 1.2, end: 2.305 }, [runsIn(2.36)]);
    expect(near).toMatchObject({ sameWord: "where", end: 2.305 });
    expect(checkDialogueJoin(tl, p, { start: 1.2, end: 57 / 25 }, [runsIn(2.36)])).toMatchObject({ sameWord: "where", end: expect.closeTo(59 / 25, 5) });
    for (const end of [2.305, 57 / 25]) expect(checkDialogueJoin(tl, p, { start: 1.2, end }, [runsIn(2.36)]).clipsAsGiven, `${end} s`).toBeUndefined();
    p.settings.fps = 30;
    // A retake that starts out of a pause keeps the end its range has, in that pause.
    expect(checkDialogueJoin(tl, p, { start: 1.22, end: 2.34 }, [page()]).sameWordJoin).toMatchObject({ end: 2.34 });
    expect(checkDialogueJoin(tl, p, { start: 1.22, end: 2.34 }, [page()]).sameWordJoin!.endMoved).toBeUndefined();
  });

  it("matches a short repeated word without correlating past its end into a following gap", () => {
    // “means, it basically”: the first “it” (1.16–1.24 s) runs straight out of “means,” and into “basically”,
    // while the second “it” (2.40–2.48 s) starts out of a pause and dips briefly before “basically”.
    const { p, tl } = fixture();
    const first = [-32, -31, -34, -36, -34, -29, -27, -30, -33, -31, -28]; // 1.08..1.30: “means,” ends ~1.16, “it” 1.16..1.24
    const second = [-68, -46, -35, -29, -27, -30, -45, -42, -30, -28];     // 2.36..2.56: “it” rises at 2.38, peaks 2.42-2.44, dips at 2.48
    const db = Array.from({ length: 250 }, (_, i) => {
      if (i >= 54 && i - 54 < first.length) return first[i - 54]!;
      if (i >= 118 && i - 118 < second.length) return second[i - 118]!;
      return (i >= 30 && i < 54) || (i >= 65 && i < 82) || (i >= 128 && i < 160) ? -32 : -68;
    });
    const rms = db.map(v => 10 ** (v / 20));
    const said = [
      { start: .6, end: 1.16, text: "means," }, { start: 1.16, end: 1.24, text: "it" }, { start: 1.24, end: 1.64, text: "basically" },
      { start: 2.38, end: 2.48, text: "it" }, { start: 2.52, end: 3.2, text: "basically" },
    ];
    const shortPage: JoinPage = { mediaId: "mic", start: 0, end: 5,
      edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .6, end: 1.66 }, { start: 2.38, end: 3.2 }] }) };
    const held = checkDialogueJoin(tl, p, { start: 1.18, end: 2.34 }, [shortPage]);
    expect(held.status).toBe("review");
    expect(held.sameWordJoin).toMatchObject({ word: "it", end: 2.34 });
    expect(held.sameWordJoin!.start).toBeGreaterThanOrEqual(1.13);
    expect(held.sameWordJoin!.start).toBeLessThanOrEqual(1.20);
  });
});

describe("a clip edge in sound", () => {
  // “…logo” runs straight into “by” with one 20 ms dip between. Seconds later an “uh” the transcript has no word
  // for ends 100 ms before “obviously”. “apple” has a stop inside it and “tree” follows with no pause.
  const said = [{ start: 1, end: 1.36, text: "logo," }, { start: 1.36, end: 1.6, text: "by" }, { start: 2.28, end: 2.9, text: "obviously" },
    { start: 3, end: 3.4, text: "apple" }, { start: 3.4, end: 3.8, text: "tree" }];
  const loud: Array<[number, number]> = [[1, 1.36], [1.38, 1.6], [2, 2.18], [2.28, 2.9], [3, 3.3], [3.32, 3.8], [4, 4.06]];
  const rms = Array.from({ length: 250 }, (_, i) => loud.some(([a, b]) => i / 50 >= a - 1e-9 && i / 50 < b - 1e-9) ? .06 : .0015);
  const heard: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms,
    speechActivity: [{ start: .95, end: 1.65 }, { start: 1.95, end: 2.95 }, { start: 2.98, end: 3.85 }] }) };
  const edge = (t: number, side: "in" | "out") => clipEdgeSound([heard], "mic", 0, t, side);

  it("finds the piece of an unexplained sound a clip starts inside, and the quiet that ends it", () => {
    expect(edge(2.142, "in")).toMatchObject({ fragment: { seconds: expect.closeTo(.038, 3), db: -24, quietAt: 2.19, quietDb: -56 }, levels: expect.stringContaining("|") });
    expect(edge(2.142, "in")).not.toHaveProperty("word");
    // In the quiet after it, or before the sound begins, the same clip is clean.
    expect(edge(2.22, "in")).toBeUndefined();
    expect(edge(1.9, "in")).toBeUndefined();
  });

  it("finds the first sound of the next word a clip ends one frame into, and leaves the dip between the words alone", () => {
    expect(edge(1.41, "out")).toMatchObject({ word: "by", fragment: { seconds: expect.closeTo(.03, 3), quietAt: 1.37 } });
    // Half a frame in is still inside the word. A few milliseconds past the dip is the dip.
    expect(edge(1.397, "out")).toMatchObject({ word: "by" });
    expect(edge(1.363, "out")).toBeUndefined();
    expect(edge(1.379, "out")).toBeUndefined();
  });

  it("keeps a kept word's own stop consonant, a whole short sound, and an edge no page measured", () => {
    expect(edge(3.4, "out")).toBeUndefined();
    expect(edge(4, "in")).toBeUndefined();
    expect(clipEdgeSound([heard], "guest", 0, 2.142, "in")).toBeUndefined();
    expect(clipEdgeSound([heard], "mic", 1, 2.142, "in")).toBeUndefined();
  });

  it("names a word split through its middle with no quiet in reach", () => {
    expect(edge(2.6, "out")).toMatchObject({ word: "obviously" });
    expect(edge(2.6, "out")).not.toHaveProperty("fragment");
  });

  it("gives the nearest clean second that plays a split word whole, and the one that leaves it out", () => {
    // A clip ending inside “obviously” is clean once it ends after the word, or before it begins.
    const out = edge(2.6, "out")!;
    expect(out.wholeAt).toBeGreaterThanOrEqual(2.9);
    expect(edge(out.wholeAt!, "out")).toBeUndefined();
    expect(out.withoutAt).toBeLessThanOrEqual(2.28);
    expect(edge(out.withoutAt!, "out")).toBeUndefined();
    // A clip starting inside it plays it whole from before it begins.
    const start = edge(2.6, "in")!;
    expect(start.wholeAt).toBeLessThanOrEqual(2.28);
    expect(edge(start.wholeAt!, "in")).toBeUndefined();
  });
});

describe("stretched scan words across a room-tone dip", () => {
  // Scan omits an abandoned syllable ("con" at 1.62-1.84) and stretches "and" backward across the 60 ms
  // room-tone dip (-60 dBFS at 1.84-1.90) while speechActivity bridges both.
  const scanWords = [
    { start: .4, end: .7, text: "seen" },
    { start: 1.4, end: 1.6, text: "those," },
    { start: 1.66, end: 2.06, text: "and" },
    { start: 2.06, end: 2.24, text: "this" },
  ];
  const loud: Array<[number, number]> = [[.4, .7], [1.4, 1.6], [1.62, 1.84], [1.90, 2.24]];
  const rms = Array.from({ length: 250 }, (_, i) => loud.some(([a, b]) => i / 50 >= a - 1e-9 && i / 50 < b - 1e-9) ? .035 : .001);
  const stretched: JoinPage = {
    mediaId: "mic", start: 0, end: 5,
    edges: joinEvidence(scanWords, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .38, end: .72 }, { start: 1.38, end: 2.26 }] }),
  };

  it("matches checkResumeQuote at the dip, rejects mid-sound, and ignores silent trailing removed words", () => {
    const { p, tl } = fixture();
    // At the -60 dBFS dip (1.87 s), "and" still sounds at speaking level after 1.87 s -> matches.
    expect(checkResumeQuote(tl, p, 1.87, [stretched], "and this")).toBe("matches");
    // Inside speaking-level sound of "and" (1.96 s, no dip) -> still rejected as different.
    expect(checkResumeQuote(tl, p, 1.96, [stretched], "and this")).toBe("different");
    // A removed word whose timing merely trails silently into room tone past the edge is NOT included.
    const trailing = [
      { start: .4, end: .7, text: "seen" },
      { start: 1.4, end: 1.90, text: "con" },
      { start: 1.90, end: 2.06, text: "and" },
      { start: 2.06, end: 2.24, text: "this" },
    ];
    const trailingPage: JoinPage = {
      mediaId: "mic", start: 0, end: 5,
      edges: joinEvidence(trailing, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .38, end: .72 }, { start: 1.38, end: 2.26 }] }),
    };
    expect(checkResumeQuote(tl, p, 1.85, [trailingPage], "and this")).toBe("matches");
    expect(checkResumeQuote(tl, p, 1.85, [trailingPage], "con and")).toBe("different");
  });

  it("omits transcriptSplitsWord in joinAudio at room tone while reporting it in sounding speech", () => {
    const { p, tl } = fixture();
    const [, atDip] = joinAudio(tl, p, { start: 1.0, end: 1.87 }, [stretched]);
    expect(atDip).toBeDefined();
    expect(atDip!.transcriptSplitsWord).toBeUndefined();
    const [, inSound] = joinAudio(tl, p, { start: 1.0, end: 1.96 }, [stretched]);
    expect(inSound).toMatchObject({ sound: "sound", transcriptSplitsWord: "and" });
  });
});

describe("unwritten spoken fillers beside word-addressed cuts", () => {
  it("keeps exact 100 ms valleys at high source timestamps despite floating-point drift", () => {
    // At 1508 s with 10 ms buckets, 1511.85 - 1511.75 evaluates to 0.09999999999990905 < 0.1 in IEEE 754.
    // "Hawkinson," (1510.90-1511.64), 100 ms valley (1511.75-1511.85), unwritten "uh," (1511.88-1512.16),
    // long pause (1512.20-1513.74), then removed "who's" (1513.74-1514.20) and kept "who" (1515.00-1515.40).
    const from = 1508, to = 1518, step = 0.01;
    const transcript = [
      { start: 1510.90, end: 1511.64, text: "Hawkinson," },
      { start: 1513.74, end: 1514.20, text: "who's" },
      { start: 1515.00, end: 1515.40, text: "who" },
    ];
    const scanWords = [
      { start: 1510.90, end: 1511.64, text: "Hawkinson," },
      { start: 1511.64, end: 1512.30, text: "uh," },
      { start: 1513.74, end: 1514.20, text: "who's" },
      { start: 1515.00, end: 1515.40, text: "who" },
    ];
    const loud: Array<[number, number]> = [[1510.90, 1511.74], [1511.86, 1512.16], [1513.74, 1514.20], [1515.00, 1515.40]];
    const rms = Array.from({ length: Math.round((to - from) / step) }, (_, i) => {
      const t = from + i * step;
      if (t >= 1511.75 - 1e-9 && t < 1511.85 - 1e-9) return 0.0008;
      if (t >= 1511.74 - 1e-9 && t < 1511.75 - 1e-9) return 0.0022;
      if (t >= 1511.85 - 1e-9 && t < 1511.86 - 1e-9) return 0.0022;
      return loud.some(([a, b]) => t >= a - 1e-9 && t < b - 1e-9) ? 0.02 : 0.0008;
    });
    const edges = joinEvidence(scanWords, {
      from, to, peaks: rms, rms,
      speechActivity: [{ start: 1510.90, end: 1512.34 }, { start: 1513.74, end: 1514.24 }, { start: 1515.00, end: 1515.44 }],
    })!;
    const cut = wordCutRange(transcript, 1, 1, () => edges, 0.05, { after: 0.06, before: 0.03 });
    expect(cut.start).toBeGreaterThanOrEqual(1511.75);
    expect(cut.start).toBeLessThan(1511.86);
    expect(cut.problems).toEqual([]);
  });

  it("cuts before an unwritten spoken filler even when the gap before it is shorter than silentValley", () => {
    // Only a 60 ms room-tone dip (1.76-1.82) sits between "Hawkinson," and unwritten "uh," (1.84-2.16) while VAD bridges both.
    const transcript = [
      { start: 1.0, end: 1.68, text: "Hawkinson," },
      { start: 3.4, end: 3.8, text: "who's" },
      { start: 4.3, end: 4.7, text: "who" },
    ];
    const scanWords = [
      { start: 1.0, end: 1.68, text: "Hawkinson," },
      { start: 1.68, end: 2.24, text: "uh," },
      { start: 3.4, end: 3.8, text: "who's" },
      { start: 4.3, end: 4.7, text: "who" },
    ];
    const rms = Array.from({ length: 500 }, (_, i) => {
      const t = i * 0.01;
      if (t >= 1.76 - 1e-9 && t < 1.82 - 1e-9) return 0.0008;
      if ((t >= 1.0 && t < 1.76) || (t >= 1.82 && t < 2.16) || (t >= 3.4 && t < 3.8) || (t >= 4.3 && t < 4.7)) return 0.025;
      return 0.0008;
    });
    const edges = joinEvidence(scanWords, {
      from: 0, to: 5, peaks: rms, rms,
      speechActivity: [{ start: 1.0, end: 2.24 }, { start: 3.4, end: 3.84 }, { start: 4.3, end: 4.74 }],
    })!;
    const cut = wordCutRange(transcript, 1, 1, () => edges, 0.05, { after: 0.06, before: 0.03 });
    expect(cut.start).toBeGreaterThanOrEqual(1.76);
    expect(cut.start).toBeLessThanOrEqual(1.82);
    expect(cut.problems).toEqual([]);
  });

  it("cuts after an unwritten spoken filler right before the resuming kept word", () => {
    // Removed "engineering," (1.0-1.5), pause (1.5-2.6), unwritten "uh," (2.6-2.94), 60 ms dip (2.94-3.00), kept "who" (3.0-3.4).
    const transcript = [
      { start: 0.4, end: 0.8, text: "first" },
      { start: 1.0, end: 1.5, text: "engineering," },
      { start: 3.0, end: 3.4, text: "who" },
    ];
    const scanWords = [
      { start: 0.4, end: 0.8, text: "first" },
      { start: 1.0, end: 1.5, text: "engineering," },
      { start: 2.6, end: 2.94, text: "uh," },
      { start: 3.0, end: 3.4, text: "who" },
    ];
    const rms = Array.from({ length: 400 }, (_, i) => {
      const t = i * 0.01;
      if (t >= 2.94 - 1e-9 && t < 3.00 - 1e-9) return 0.0008;
      if ((t >= 0.4 && t < 0.8) || (t >= 1.0 && t < 1.5) || (t >= 2.6 && t < 2.94) || (t >= 3.0 && t < 3.4)) return 0.025;
      return 0.0008;
    });
    const edges = joinEvidence(scanWords, {
      from: 0, to: 4, peaks: rms, rms,
      speechActivity: [{ start: 0.4, end: 0.8 }, { start: 1.0, end: 1.5 }, { start: 2.6, end: 3.4 }],
    })!;
    const cut = wordCutRange(transcript, 1, 1, () => edges);
    expect(cut.end).toBeGreaterThanOrEqual(2.94);
    expect(cut.end).toBeLessThanOrEqual(3.00);
    expect(cut.problems).toEqual([]);
  });

  it("does not pull a word-addressed cut across a non-filler unwritten word or a silent hallucinated filler", () => {
    // Non-filler "he's" (2.80-3.00) sits right before kept "basically" (3.00-3.50) with a pause before "he's": must keep "he's".
    const transcript = [
      { start: 0.4, end: 0.8, text: "one" },
      { start: 1.0, end: 1.4, text: "of" },
      { start: 3.0, end: 3.5, text: "basically" },
    ];
    const scanWithContent = [
      { start: 0.4, end: 0.8, text: "one" },
      { start: 1.0, end: 1.4, text: "of" },
      { start: 2.8, end: 3.0, text: "he's" },
      { start: 3.0, end: 3.5, text: "basically" },
    ];
    const rms = Array.from({ length: 400 }, (_, i) => {
      const t = i * 0.01;
      return ((t >= 0.4 && t < 0.8) || (t >= 1.0 && t < 1.4) || (t >= 2.8 && t < 3.5)) ? 0.025 : 0.0008;
    });
    const edgesContent = joinEvidence(scanWithContent, {
      from: 0, to: 4, peaks: rms, rms,
      speechActivity: [{ start: 0.4, end: 0.8 }, { start: 1.0, end: 1.4 }, { start: 2.8, end: 3.5 }],
    })!;
    const cutContent = wordCutRange(transcript, 1, 1, () => edgesContent);
    expect(cutContent.end).toBeLessThanOrEqual(2.8);

    // Silent hallucinated "uh," right after "one" (0.82-0.90, pure room tone): ignored, normal padded quiet after "one".
    const scanWithSilentUh = [
      { start: 0.4, end: 0.8, text: "one" },
      { start: 0.82, end: 0.90, text: "uh," },
      { start: 1.4, end: 1.8, text: "two" },
      { start: 2.6, end: 3.0, text: "three" },
    ];
    const transcript2 = [
      { start: 0.4, end: 0.8, text: "one" },
      { start: 1.4, end: 1.8, text: "two" },
      { start: 2.6, end: 3.0, text: "three" },
    ];
    const rms2 = Array.from({ length: 400 }, (_, i) => {
      const t = i * 0.01;
      return ((t >= 0.4 && t < 0.8) || (t >= 1.4 && t < 1.8) || (t >= 2.6 && t < 3.0)) ? 0.025 : 0.0008;
    });
    const edgesSilent = joinEvidence(scanWithSilentUh, {
      from: 0, to: 4, peaks: rms2, rms: rms2,
      speechActivity: [{ start: 0.4, end: 0.8 }, { start: 1.4, end: 1.8 }, { start: 2.6, end: 3.0 }],
    })!;
    const cutSilent = wordCutRange(transcript2, 1, 1, () => edgesSilent);
    expect(cutSilent.start).toBeCloseTo(0.8 + AIR_AFTER_SPEECH, 2);
    expect(cutSilent.dips).toEqual([]);
  });

  it("keeps wordCutRange room before a mistimed removed word's midpoint so frame rounding never leaves it playing", () => {
    // Modeled on gemini-4-argon @927.42: "everything," (926.94-927.42), "of" timed over silence (927.42-927.54, mid 927.48),
    // actual silence 927.45-927.56, actual "of" at 927.57-927.60, "course" at 927.68-928.02, pause, then "of" (930.58-930.70).
    const from = 926.5, to = 931.5, step = 0.01;
    const said = [
      { start: 926.94, end: 927.42, text: "everything," },
      { start: 927.42, end: 927.54, text: "of" },
      { start: 927.60, end: 928.02, text: "course," },
      { start: 930.58, end: 930.70, text: "of" },
    ];
    const rms = Array.from({ length: Math.round((to - from) / step) }, (_, i) => {
      const t = from + i * step;
      if ((t >= 926.94 && t < 927.415) || (t >= 927.57 && t < 927.60) || (t >= 927.68 && t < 928.02) || (t >= 930.58 && t < 930.70)) return 0.02;
      if (t >= 927.415 && t < 927.44) return 0.008; // word decay tail (-42 dBFS)
      return 0.001;
    });
    const edges = joinEvidence(said, {
      from, to, peaks: rms, rms,
      speechActivity: [{ start: 926.94, end: 927.44 }, { start: 927.57, end: 928.02 }, { start: 930.58, end: 930.70 }],
    })!;
    const cut = wordCutRange(said, 1, 2, () => edges);
    const fps = 30000 / 1001;
    const framedStart = edgeOnFrame(cut.start, cut.room.start, fps, t => t);
    // Must stay in the silence (927.44..927.57) AND strictly before "of"'s midpoint (927.48) so "of" is cleanly removed instead of playing twice.
    expect(cut.start).toBeGreaterThanOrEqual(927.44);
    expect(cut.start).toBeLessThan(927.48);
    expect(framedStart).toBeLessThan(927.48);
    expect(framedStart).toBeGreaterThanOrEqual(927.44);
  });

  it("cuts an intake breath before the incoming word on pauseCutRange even across a brief tick", () => {
    // Modeled on grok-4-7 @2065.36-2065.84: "graph." (2057.0-2057.42), quiet to 2065.36, soft breath 2065.37-2065.64
    // (peaking -49 dBFS, 25 dB under "But"), clean room 2065.65-2065.79, 10 ms -53 dBFS tick at 2065.80,
    // 40 ms room 2065.81-2065.84, "But" (2065.82-2066.10, peaking -24 dBFS).
    const from = 2056.5, to = 2066.5, step = 0.01;
    const said = [
      { start: 2057.0, end: 2057.42, text: "graph." },
      { start: 2065.82, end: 2066.10, text: "But" },
    ];
    const db = Array.from({ length: Math.round((to - from) / step) }, (_, i) => {
      const t = from + i * step;
      if (t >= 2057.0 && t < 2057.42) return -26;
      if (t >= 2065.85 && t < 2066.10) return -24;
      if (t >= 2065.37 && t < 2065.65) return -49;
      if (t >= 2065.795 && t < 2065.805) return -53;
      return -62;
    });
    const rms = db.map(v => 10 ** (v / 20));
    const edges = joinEvidence(said, {
      from, to, peaks: rms, rms,
      // VAD wakes early on the breath at 2065.36 and stays on through "But".
      speechActivity: [{ start: 2057.0, end: 2057.44 }, { start: 2065.36, end: 2066.10 }],
    })!;
    const cut = pauseCutRange(said[0]!, said[1]!, () => edges, 0.15);
    // Cut ends in the clean room right before "But" (2065.65-2065.80), not back before the breath at 2065.33.
    expect(cut.end).toBeGreaterThan(2065.70);
    expect(cut.end).toBeLessThan(2065.82);
    expect(cut.breath).toContain("A breath precedes “But”");
    // breath: "keep" preserves the intake breath before "But".
    const kept = pauseCutRange(said[0]!, said[1]!, () => edges, 0.15, undefined, undefined, { breath: "keep" });
    expect(kept.end).toBeLessThan(2065.37);
    expect(kept.breath).toContain("breath keep");
  });

  it("skips a zero-duration aligner-unplaced kept neighbor across a single quiet run without swallowing speech islands", () => {
    // Modeled on "that um [it: 0s] ... says": the aligner collapsed soft "it" onto "um"'s end (2.20-2.20),
    // leaving 1.2 s of pure silence before "says" (3.54-3.84). Removing "um" should reach into the silence before "says"
    // rather than stopping at 2.20 and stranding "um"'s tail.
    const from = 0.5, to = 4.5, step = 0.01;
    const said = [
      { start: 1.0, end: 1.3, text: "that" },
      { start: 2.0, end: 2.2, text: "um" },
      { start: 2.2, end: 2.2, text: "it" },
      { start: 3.54, end: 3.84, text: "says" },
    ];
    const makeEdges = (island?: [number, number]) => {
      const db = Array.from({ length: Math.round((to - from) / step) }, (_, i) => {
        const t = from + i * step;
        if ((t >= 1.0 && t < 1.3) || (t >= 2.0 && t < 2.22) || (t >= 3.50 && t < 3.84)) return -30;
        if (island && t >= island[0] && t < island[1]) return -32;
        return -72;
      });
      const rms = db.map(v => 10 ** (v / 20));
      const voice = [
        { start: 1.0, end: 1.3 }, { start: 2.0, end: 2.24 },
        ...(island ? [{ start: island[0], end: island[1] }] : []),
        { start: 3.48, end: 3.84 },
      ];
      return joinEvidence(said, { from, to, peaks: rms, rms, speechActivity: voice })!;
    };
    const clean = wordCutRange(said, 1, 1, () => makeEdges());
    expect(clean.end).toBeGreaterThan(3.3);
    expect(clean.end).toBeLessThan(3.48);
    expect(clean.problems).toEqual([]);

    // When a separate speech island sits inside the gap, keep the zero-duration neighbor so the island isn't swallowed.
    const withIsland = wordCutRange(said, 1, 1, () => makeEdges([2.75, 2.95]));
    expect(withIsland.end).toBeLessThan(2.75);
  });

  it("does not label a room-tone stop closure as in sound or suggest a louder point as quieter", () => {
    const said = [
      { start: .7, end: 1, text: "these" },
      { start: 1, end: 1.72, text: "complaints" },
      { start: 1.74, end: 2.0, text: "and" },
      { start: 3.6, end: 3.9, text: "next" },
    ];
    const talk = [{ start: .7, end: 2.0 }, { start: 3.6, end: 3.9 }];
    const dbToRms = (db: number) => 10 ** (db / 20);
    // Stop closure inside “complaints” at 1.60–1.62 s is -71 dBFS (below room-tone dip bar -55 dBFS),
    // “s” sounds on at -40 dBFS, and the measured pauses sit at -64 dBFS (louder than the -71 dBFS closure).
    const rms = Array.from({ length: 500 }, (_, i) => {
      const t = i / 100;
      if (i >= 160 && i <= 162) return dbToRms(-71);
      if (i >= 163 && i <= 172) return dbToRms(-28);
      return talk.some(v => v.start <= t && t < v.end) ? dbToRms(-28) : dbToRms(-64);
    });
    const closurePage: JoinPage = {
      mediaId: "mic",
      start: 0,
      end: 5,
      edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }),
    };
    const { p, tl } = fixture();
    const held = checkDialogueJoin(tl, p, { start: 1.625, end: 3.5 }, [closurePage], { start: 1.625, end: 3.5 });
    expect(held.status).toBe("review");
    expect(held.reason).not.toContain("in sound");
    expect(held.reason).toContain("The start sits at room tone (-71 dBFS) outside a measured pause");
    expect(held.reason).toContain("nearest measured pause");
    expect(held.reason).not.toContain("nearest quiet or low point");
    expect(held.reason).not.toContain("1.615 s");
  });
});
