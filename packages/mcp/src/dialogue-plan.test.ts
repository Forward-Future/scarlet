import { describe, expect, it } from "vitest";
import { DialogueCutsRequest } from "@scarlet/shared";
import { createProject, cutSliverLimit, emptyTimeline, frameAlignedRemoval, makeMediaClip, type AudioTrackSelection, type MediaAsset, type MediaClip, type TimeRange } from "@scarlet/timeline";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { joinEvidence, type JoinPage } from "./dialogue-join.js";
import { cutsReach, dialogueGate, equivalentShifts, joinPlays, keptText, planDialogueBatch, planDialogueCuts, quotesAwayFromCut, resolveCutRange, timelineWordsNear, type DialogueCutInput, type DialoguePlanSources } from "./dialogue-plan.js";
import { firstCutRanges, KeepsNeedRevision } from "./first-cut-ranges.js";

const words = [
  { start: 1, end: 1.38, text: "finish" }, { start: 1.8, end: 2.2, text: "first" },
  { start: 3.4, end: 3.86, text: "next" },
];
const voice = [{ start: .98, end: 1.44 }, { start: 1.8, end: 2.26 }, { start: 3.4, end: 3.94 }];
const levels = Array.from({ length: 250 }, (_, i) => voice.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
const page: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(words, { from: 0, to: 5, peaks: levels, rms: levels, speechActivity: voice }) };

function fixture() {
  const p = createProject("Plan", { fps: 30 });
  p.media = [{ id: "mic", kind: "audio", name: "Mic", path: "mic.wav", hasAudio: true } satisfies MediaAsset];
  const tl = emptyTimeline(p.id);
  tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0)];
  const measured: Array<{ mediaId: string; t: number }> = [];
  const sources: DialoguePlanSources = { evidence: new DialogueEvidence(), pages: () => [page], project: async () => p,
    words: async () => words, measure: async points => { measured.push(...points); } };
  return { tl, sources, measured };
}
const cut = (c: Partial<DialogueCutInput>): DialogueCutInput => ({ kind: "retake", decision: "cut", reason: "Earlier take.", ...c });
const refs = { word: { mediaId: "mic", fromWord: 1, toWord: 1 }, range: { mediaId: "mic", fromWord: 0, toWord: 2 } };
/** A stretch of mic at a timeline time, on the audio track or, with track 0, the video track. */
const take = (from: number, to: number, at: number, speed = 1, track = 1) => ({ track, clip: makeMediaClip("mic", from, to, at, { speed }) });
type Take = ReturnType<typeof take>;
function laidOut(takes: Take[]) {
  const f = fixture();
  for (const track of f.tl.tracks) track.clips = [];
  for (const { track, clip } of takes) f.tl.tracks[track]!.clips.push(clip);
  return f;
}

/** The mic with a second recording beside it: its level at each second, where it has a voice, and the words read on it. */
async function withSecond(level: (t: number) => number, talk: TimeRange[], read: typeof words = []) {
  const f = fixture(), { media } = await f.sources.project();
  const rms = Array.from({ length: 250 }, (_, i) => level(i / 50));
  media.push({ ...media[0]!, id: "second" });
  f.tl.tracks[0]!.clips = [makeMediaClip("second", 0, 5, 0)];
  f.sources.pages = () => [page, { mediaId: "second", start: 0, end: 5, edges: joinEvidence(read, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) }];
  return f;
}

type Planned = Awaited<ReturnType<typeof planDialogueCuts>>;
/** A plan that saves, and the gate line of one of its cuts by its index in the submitted list. */
async function whenSaved(planned: Planned | Promise<Planned>, cut = 0) {
  const plan = await planned;
  if (plan.outcome !== "ready") throw new Error(`Not saved: ${JSON.stringify(plan)}`);
  return { plan, line: plan.gate.get(cut) };
}

function partialWordFixture() {
  const { sources, tl } = fixture();
  const scan = [{ start: 1.4, end: 1.88, text: "set" }, { start: 2.008, end: 2.2, text: "it" },
    { start: 3.26, end: 3.50, text: "it" }, { start: 3.55, end: 3.73, text: "down" }];
  const acoustic = [{ start: 1.44, end: 1.84, text: "set" }, { start: 2.012, end: 2.04, text: "i" },
    { start: 3.28, end: 3.46, text: "it" }, { start: 3.58, end: 3.70, text: "down" }];
  sources.crossfadeFrames = 2;
  sources.words = async () => scan;
  sources.readKeptWords = async (_id, _stream, from, to) => acoustic.filter(w => w.start < to && w.end > from)
    .map(w => ({ ...w, start: Math.max(from, w.start), end: Math.min(to, w.end) }));
  return { tl, sources, scan };
}

describe("dialogue plan", () => {
  it("refuses a pause trim where the scan read words the transcript doesn't have, though they never reach speaking level", async () => {
    // Said: “And it just feel, uh, let's see. It just feels like”. The transcript has “And it [3.8 s] just feels like”,
    // and the abandoned words trail off quietly, so no sound at speaking level sits in the “pause” (2026-11-19).
    const stored = [{ text: "And", start: .5, end: .75 }, { text: "it", start: 1.1, end: 1.5 }, { text: "just", start: 5.3, end: 5.6 },
      { text: "feels", start: 5.6, end: 5.9 }, { text: "like", start: 5.9, end: 6.1 }];
    const read = [{ text: "And", start: .5, end: .7 }, { text: "it", start: .7, end: .8 }, { text: "just", start: .95, end: 1.3 }, { text: "feel,", start: 1.4, end: 1.75 },
      { text: "uh,", start: 1.75, end: 2.3 }, { text: "let's", start: 3.4, end: 3.6 }, { text: "see.", start: 3.6, end: 3.9 }, { text: "It", start: 5.2, end: 5.3 },
      { text: "just", start: 5.3, end: 5.6 }, { text: "feels", start: 5.6, end: 5.9 }, { text: "like", start: 5.9, end: 6.1 }];
    const loud = [{ start: .5, end: 1.75 }, { start: 5.2, end: 6.1 }];
    const rms = Array.from({ length: 400 }, (_, i) => loud.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    const { tl, sources } = laidOut([take(0, 8, 0)]);
    const scanned: JoinPage = { mediaId: "mic", start: 0, end: 8, edges: joinEvidence(stored, { from: 0, to: 8, peaks: rms, rms, speechActivity: loud }) };
    sources.pages = () => [scanned];
    sources.words = async () => stored;
    const trim = { tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .1 })] };
    // Without the scan's reading there is nothing to say the pause holds words, and the trim saves.
    expect((await planDialogueCuts(trim, sources)).outcome).toBe("ready");
    sources.evidence.scans.push({ ...scanned, segments: [{ id: "s", start: .5, end: 6.1, text: read.map(w => w.text).join(" "), words: read }] });
    const plan = await planDialogueCuts(trim, sources);
    expect(plan.outcome).toBe("needsRevision");
    const [dispute] = plan.outcome === "needsRevision" ? plan.disputedEdges : [];
    expect(dispute!.reason).toContain("The transcript has nothing between “it” and “just” (#1, #2) for 3.80 s, but the scan read “just feel, uh, let's see. It” at 0.95–5.30 s in mic");
    expect(dispute!.reason).toContain("A pause trim removes quiet only, so this one was not saved. The scan reads “And it just feel, uh, let's see. It just feels like” there, where the transcript has “it just”.");
    expect(dispute!.reason).toContain("give the range in timeline seconds as the kind of cut it is");
  });

  it("saves a pause trim whose unwritten words sit beside the quiet it takes, and says what they are", async () => {
    // Said: “And it feel, uh, ... It just feels like”. The words the transcript lacks end before the quiet the trim takes
    // out, so they play whatever it does: the trim saves, and its gate line says what the scan read (rule 5). Only
    // words inside the trimmed quiet still keep a trim out.
    const stored = [{ text: "And", start: .5, end: .75 }, { text: "it", start: 1.1, end: 1.5 }, { text: "just", start: 5.3, end: 5.6 },
      { text: "feels", start: 5.6, end: 5.9 }, { text: "like", start: 5.9, end: 6.1 }];
    const read = [{ text: "And", start: .5, end: .75 }, { text: "it", start: 1.1, end: 1.5 }, { text: "feel,", start: 1.55, end: 1.9 }, { text: "uh,", start: 1.9, end: 2.3 },
      { text: "just", start: 5.3, end: 5.6 }, { text: "feels", start: 5.6, end: 5.9 }, { text: "like", start: 5.9, end: 6.1 }];
    const loud = [{ start: .5, end: 2.3 }, { start: 5.3, end: 6.1 }];
    const rms = Array.from({ length: 400 }, (_, i) => loud.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    const { tl, sources } = laidOut([take(0, 8, 0)]);
    const scanned: JoinPage = { mediaId: "mic", start: 0, end: 8, edges: joinEvidence(read, { from: 0, to: 8, peaks: rms, rms, speechActivity: loud }) };
    sources.pages = () => [scanned];
    sources.words = async () => stored;
    sources.evidence.scans.push({ ...scanned, segments: [{ id: "s", start: .5, end: 6.1, text: read.map(w => w.text).join(" "), words: read }] });
    const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .1 })] }, sources));
    expect(plan.decisions).toMatchObject([{ review: false }]);
    expect(plan.decisions[0]!.start).toBeGreaterThanOrEqual(2.3);
    expect(line).toMatchObject({ cut: 0, outcome: "cut" });
    expect(line!.evidence).toContain("but the scan read “feel, uh,” at 1.55–2.30 s in mic");
    expect(line!.evidence).toContain("The trim takes out only the quiet beside them, and they play on.");
    expect(line!.evidence).toContain("Saved as you placed it");
  });

  it("stages a pause trim that takes a whole sound no word explains, with what is read there, whatever unsureJoins says", async () => {
    // Said: “what is happening? Us— We also have”. The transcript has “happening? We”, with 1.6 s between them. Two passes
    // over one recording asked for this trim, were refused it for the sound it holds, and never came back: “Us—” played
    // in both videos (2026-12-15).
    const stored = [{ text: "what", start: .4, end: .6 }, { text: "is", start: .6, end: .75 }, { text: "happening?", start: .8, end: 1.3 },
      { text: "We", start: 2.94, end: 3.1 }, { text: "also", start: 3.1, end: 3.4 }];
    const said = [...stored.slice(0, 3), { text: "us", start: 1.98, end: 2.26 }, ...stored.slice(3)];
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start <= i / 50 && i / 50 < w.end) ? .12 : .001);
    const planned = async (sound: { start: number; end: number }, over: Partial<Parameters<typeof planDialogueCuts>[0]> = {}) => {
      const { tl, sources } = laidOut([take(0, 5, 0)]);
      sources.pages = () => [{ mediaId: "mic", start: 0, end: 5, edges: joinEvidence(stored, { from: 0, to: 5, peaks: rms, rms, speechActivity: said.map(({ start, end }) => ({ start, end })) }) }];
      sources.words = async () => stored;
      sources.sound = async (_id, range) => {
        const run = { start: Math.max(sound.start, range.start), end: Math.min(sound.end, range.end) };
        return run.end > run.start ? { seconds: run.end - run.start, runs: [run] } : { seconds: 0, runs: [] };
      };
      sources.readKeptWords = async () => said;
      return planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 2, leave: .12, reason: "Long wait." })], ...over }, sources);
    };
    for (const unsureJoins of [undefined, "cut"] as const) {
      const { plan, line } = await whenSaved(planned(said[3]!, { unsureJoins }));
      expect(plan.decisions).toMatchObject([{ kind: "pause", review: true, reason: "Long wait.",
        held: expect.stringContaining("This pause holds 0.28 s of sound at speaking level that no word explains") }]);
      expect(plan.decisions[0]!.start).toBeLessThan(1.98);
      expect(plan.decisions[0]!.end).toBeGreaterThan(2.26);
      expect(line).toMatchObject({ cut: 0, asked: "cut", outcome: "review" });
      expect(line!.evidence).toContain("says “what is happening? us We also”, where the transcript has “happening? We”");
      expect(line!.evidence).toContain("with the sound in it, for you to cut or keep");
    }
    // Staged by the agent itself, it reads the same evidence.
    const own = await whenSaved(planned(said[3]!, { cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 2, leave: .12, decision: "review" })] }));
    expect(own.line).toMatchObject({ outcome: "review", evidence: expect.stringContaining("no word explains") });
    // A sound that runs on past where the trim ends would be cut in two: that trim is still turned away.
    const through = await planned({ start: 1.98, end: 2.94 });
    expect(through.outcome === "needsRevision" && through.disputedEdges[0]!.reason).toContain("A pause trim removes quiet only, so this one was not saved.");
  });

  it("a pause cannot remove a spoken word by its transcript index", async () => {
    const { tl, sources } = fixture();
    // Word #1 is “first”. A word range removes that word, unlike afterWord, which trims the quiet following it.
    const bad = cut({ ...refs.word, kind: "pause" });
    const local = { tl, localPauses: true, range: { start: 0, end: 5 } };
    expect(await planDialogueCuts({ ...local, cuts: [bad] }, sources)).toMatchObject({
      outcome: "needsRevision", disputedEdges: [{ cuts: [0], reason: expect.stringContaining("afterWord") }],
    });
    expect(await planDialogueCuts({ ...local, cuts: [{ ...bad, decision: "keep" }] }, sources)).toMatchObject({ outcome: "preserved" });
    const quiet = cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .2 });
    const batch = await planDialogueBatch({ tl, localPauses: false, cuts: [{ ...bad, decision: "review" }, quiet] }, sources);
    expect(batch.setAside?.cuts).toEqual([0]);
    expect(batch.plan).toMatchObject({ outcome: "ready", decisions: [{ kind: "pause", review: false }] });
    if (batch.plan.outcome === "ready") expect(batch.plan.decisions[0]!.start).toBeGreaterThanOrEqual(words[1]!.end);
  });

  it("reads a pause given in seconds for words and holds one whose edge stays in a word, as it does a pause named by its word", async () => {
    // The fixture's quiet runs 2.26–3.4 s between “first” and “next”.
    const { tl, sources } = fixture();
    const plan = (start: number, end: number) => planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", start, end, reason: "Wait." })] }, sources);
    // A range over “first” is not a pause: it goes back with the words it holds, and nothing is saved.
    const over = await plan(1.5, 3.2);
    expect(over.outcome).toBe("needsRevision");
    const [dispute] = over.outcome === "needsRevision" ? over.disputedEdges : [];
    expect(dispute!.reason).toContain("It holds “first” at 1.80–2.20 s on version");
    expect(dispute!.reason).toContain("A pause trim removes quiet only, so this one was not saved.");
    // Words only the scan read are words too: whole inside the range, they wait for the agent's decision with it.
    sources.evidence.scans.push({ ...page, segments: [{ id: "s", start: 1, end: 3.86, text: "", words: [...words.slice(0, 2), { start: 2.7, end: 2.9, text: "so" }, words[2]!] }] });
    const heard = await whenSaved(plan(2.4, 3.2));
    expect(heard.plan.decisions).toMatchObject([{ start: 2.4, end: 3.2, review: true, kind: "pause", reason: "Wait.", held: expect.stringContaining("The scan read “so” at 2.70–2.90 s on version") }]);
    expect(heard.line).toMatchObject({ outcome: "review", asked: "cut", evidence: expect.stringContaining("for you to cut or keep") });
    // A range whose edge goes through them is not one to decide on as placed.
    const through = await plan(2.75, 3.2);
    expect(through.outcome === "needsRevision" && through.disputedEdges[0]!.reason).toContain("A pause trim removes quiet only, so this one was not saved.");
    sources.evidence.scans.length = 0;
    // Quiet throughout, it saves.
    expect(await plan(2.4, 3.2)).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
    // An edge typed into the start of “next” goes back onto the quiet before it, which keeps the word.
    const into = await plan(2.4, 3.5);
    expect(into).toMatchObject({ outcome: "ready", decisions: [{ review: false, end: expect.closeTo(3.35, 1) }] });
    // Typed into two words said straight through, short of either's middle, it has no quiet to go to. It is held for a
    // closer look, not applied with both edges inside words.
    const said = [{ start: 1, end: 1.5, text: "alpha" }, { start: 1.5, end: 2, text: "beta" }, { start: 3, end: 3.5, text: "gamma" }];
    const talk = [{ start: 1, end: 2 }, { start: 3, end: 3.5 }];
    const rms = Array.from({ length: 250 }, (_, i) => talk.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) }];
    sources.words = async () => said;
    const inWords = await plan(1.3, 1.7);
    expect(inWords).toMatchObject({ outcome: "ready", decisions: [{ start: 1.3, end: 1.7, review: true }] });
  });

  it("refuses a seconds-based pause cut that starts on an internal dip inside a long word and cuts through its remaining syllable", async () => {
    // "CIRG.org." spans 1.0–3.27 s with a brief dip around 2.55–2.70 s between "dot" and "org" (loud at 2.75–3.15 s),
    // followed by "It" at 3.96 s. A pause cut starting at 2.58 s falls in the quiet dip, past the word's midpoint,
    // and would chop "org" unless secondsPauseHolds inspects sound inside the straddling word.
    const { tl, sources } = fixture();
    const said = [{ start: 1.0, end: 3.27, text: "CIRG.org." }, { start: 3.96, end: 4.15, text: "It" }];
    const talk = [{ start: 1.0, end: 2.50 }, { start: 2.75, end: 3.15 }, { start: 3.96, end: 4.15 }];
    const rms = Array.from({ length: 250 }, (_, i) => talk.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) }];
    sources.words = async () => said;
    sources.sound = async (_mediaId, range) => {
      const runs = talk
        .map(v => ({ start: Math.max(v.start, range.start), end: Math.min(v.end, range.end) }))
        .filter(r => r.end - r.start > .01);
      return { seconds: runs.reduce((n, r) => n + (r.end - r.start), 0), runs };
    };
    const plan = (start: number, end: number) => planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", start, end, reason: "Trim pause." })] }, sources);
    const chopped = await plan(2.58, 3.88);
    expect(chopped.outcome).toBe("needsRevision");
    expect(chopped.outcome === "needsRevision" && chopped.disputedEdges[0]!.reason).toContain("It holds 0.40 s of sound at speaking level inside “CIRG.org.”, at 2.75–3.15 s on version");
    // A pause starting after "org" (touching only the tiny onset of "It" within snapLimit) still snaps cleanly.
    const clean = await plan(3.30, 4.02);
    expect(clean).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
  });

  it("starts a word cut before the breath after the kept word unless breath keep asks, and names the breath in the gate either way", async () => {
    // “simulation.” sounds to 1.4 s, the room for 80 ms, a breath at -50 dBFS to 1.6 s, the room again, “I thought”
    // from 1.82 s, with the speech detector on throughout (dialogue-join.test.ts).
    const { tl, sources } = fixture();
    const said = [{ start: 1, end: 1.4, text: "simulation." }, { start: 1.82, end: 2, text: "I" }, { start: 2, end: 2.3, text: "thought" }, { start: 3, end: 3.4, text: "test" }];
    const sound = [[1, 1.4], [1.82, 2.3], [3, 3.4]];
    const rms = Array.from({ length: 250 }, (_, i) => sound.some(([a, b]) => a! <= i/50 && i/50 < b!) ? .12 : i/50 >= 1.48 && i/50 < 1.6 ? .003 : i/50 >= 1.4 && i/50 < 1.82 ? .0008 : .0004);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: 1, end: 2.32 }, { start: 3, end: 3.42 }] }) }];
    sources.words = async () => said;
    const request = { tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 2 })] };
    const measured = "A breath follows “simulation”: 0.12 s at up to -50 dBFS (32 dB under the word), in no word; the cut starts ";
    // By default, the stock skill's: in the room right after the word, on its frame.
    const plan = await planDialogueCuts(request, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: 1.433, end: 2.967, review: false }] });
    if (plan.outcome !== "ready") return;
    expect(dialogueGate(plan).decisions).toEqual([{ cut: 0, kind: "retake", words: "I thought", asked: "cut", outcome: "cut", range: [1.43, 2.97],
      evidence: measured + "before it (breath cut).", plays: "… simulation. ‖ test …" }]);
    // Asked to keep it: in the quiet after the breath, padded as usual, and the breath plays.
    const kept = await planDialogueCuts(request, { ...sources, breath: "keep" });
    expect(kept).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(1.65, 1), end: plan.decisions[0]!.end, review: false }] });
    if (kept.outcome !== "ready") return;
    expect(kept.decisions[0]!.start).toBeGreaterThan(1.6);
    expect(kept.gate.get(0)?.evidence).toBe(measured + "after it, so it plays (breath keep).");
    // Without a breath there the gate says nothing of one, kept or not.
    const { sources: plain } = fixture();
    const without = await planDialogueCuts({ tl, localPauses: false, cuts: [cut(refs.word)] }, { ...plain, breath: "keep" });
    expect(without).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(1.49, 1), review: false }] });
    expect(without.outcome === "ready" && without.gate.get(0)).toEqual({ cut: 0, kind: "retake", words: "first", asked: "cut", outcome: "cut", range: expect.any(Array),
      plays: "… finish ‖ next …" });
  });

  it("names in the gate a breath the quiet after the kept word holds, and keeps it when asked", async () => {
    // “yeah, it's okay”: the room 0.1 s after “okay”, a breath at -46 dBFS to 1.7 s with the detector still on, the
    // quiet to “so” at 2.4 s (dialogue-join.test.ts).
    const { tl, sources } = fixture();
    const said = [{ start: .6, end: 1, text: "it's" }, { start: 1, end: 1.4, text: "okay" }, { start: 2.4, end: 2.6, text: "so" }, { start: 3.2, end: 3.6, text: "next" }];
    const sound = [[.6, 1.4], [2.4, 2.6], [3.2, 3.6]];
    const rms = Array.from({ length: 250 }, (_, i) => sound.some(([a, b]) => a! <= i/50 && i/50 < b!) ? .12 : i/50 >= 1.5 && i/50 < 1.7 ? .005 : .0004);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .6, end: 1.72 }, { start: 2.4, end: 2.62 }, { start: 3.2, end: 3.62 }] }) }];
    sources.words = async () => said;
    const request = { tl, localPauses: false, cuts: [cut({ kind: "filler", mediaId: "mic", fromWord: 2, toWord: 2 })] };
    const measured = "A breath follows “okay”: 0.20 s at up to -46 dBFS (28 dB under the word), in no word; the cut starts ";
    const plan = await planDialogueCuts(request, sources);
    // On the frame nearest 0.05 s after the word, before the breath at 1.5 s, as before.
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: 1.467, review: false }] });
    expect(plan.outcome === "ready" && plan.gate.get(0)?.evidence).toBe(measured + "before it (breath cut).");
    const kept = await planDialogueCuts(request, { ...sources, breath: "keep" });
    expect(kept).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(1.75, 1), review: false }] });
    expect(kept.outcome === "ready" && kept.decisions[0]!.start).toBeGreaterThan(1.7);
    expect(kept.outcome === "ready" && kept.gate.get(0)?.evidence).toBe(measured + "after it, so it plays (breath keep).");
  });

  it("keeps short named words inside a removal when the only quiet is on their far sides", async () => {
    const { tl, sources } = fixture();
    const said = [
      { text: "ready", start: .50, end: .90 }, { text: "now", start: .90, end: 1.06 },
      { text: "start", start: 1.36, end: 1.60 }, { text: "over", start: 1.96, end: 2.18 },
      { text: "again", start: 2.18, end: 2.55 },
    ];
    // “now” follows “ready” without a pause; “over” runs into “again”. Both pauses are inside the removal.
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .1 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: said }) }];
    sources.words = async () => said;
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 3 })] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: .9, end: 2.18, review: true }] });
    if (plan.outcome === "ready") expect(plan.gate.get(0)?.evidence).toContain("No pause on either side of “now start over”");
    // The held cut says what Scarlet measured, what the join plays and what keeping it plays, for the agent to settle.
    if (plan.outcome === "ready") expect(plan.decisions[0]!.held).toBe("The words named run on into the ones beside them at the start and end: no pause or low point where they part, a join in running speech. As placed the join plays “… ready ‖ again …”. Kept, it plays “… ready now start over again …”.");
  });

  /** “there was a time where would … where you would”: the levels of the recording, in 20 ms steps (dialogue-join.test.ts). */
  function sameWordFixture() {
    const { tl, sources } = fixture();
    const first = [-45.4, -51.4, -53.1, -47.7, -45.4, -43, -42, -32.7, -30.4, -29.2, -28.1, -27.5, -29.2, -37.2, -36.7, -37, -35.6, -33.3, -33.7, -37.9, -40.9, -40.4,
      -39.1, -38.5, -38.1, -39.4, -39.9, -38.9, -37.9, -36.6, -36.4, -42.7, -42.8, -45, -51.2, -58.4, -64.8, -66.6, -60.9, -66.7, -67.6, -71, -73.7];
    const second = [-74.6, -44.4, -37.4, -33.7, -31.9, -32.4, -36.7, -39.5, -40.3, -41.7, -42.3, -40.7];
    const rms = Array.from({ length: 250 }, (_, i) => {
      const t = i * .02;
      const db = t >= .9 - 1e-9 && i - 45 < first.length ? first[i - 45]! : i >= 118 && i - 118 < second.length ? second[i - 118]!
        : (t >= .4 && t < .9) || (i >= 130 && t < 3.3) ? -36 : -70;
      return 10 ** (db / 20);
    });
    const said = [{ start: .62, end: .76, text: "there" }, { start: .76, end: .9, text: "was" }, { start: .9, end: .98, text: "a" }, { start: .98, end: 1.22, text: "time" },
      { start: 1.22, end: 1.42, text: "where" }, { start: 1.42, end: 1.62, text: "would" }, { start: 2.34, end: 2.54, text: "where" }, { start: 2.54, end: 2.7, text: "you" },
      { start: 2.8, end: 3.3, text: "would" }];
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: .4, end: 1.64 }, { start: 2.38, end: 3.3 }] }) }];
    sources.words = async () => said;
    return { tl, sources };
  }

  it("starts a cut where a restart's repeated word begins and stages it by default, with what was measured", async () => {
    const { tl, sources } = sameWordFixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 4, toWord: 5 })] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(36 / 30, 5), review: true }] });
    if (plan.outcome !== "ready") return;
    expect(plan.decisions[0]!.unheard).toBe(true);
    expect(plan.decisions[0]!.held).toBe("Placed from 1.2 s, where the first “where” begins: the word before runs into it with no pause, so Scarlet found its start by matching it to the second “where” on their sound. " +
      "No kept word is cut as measured. Nothing Scarlet measures says how the join plays: like any join it can't place cleanly, a cut there applies as placed with unsureJoins cut and otherwise waits in review, where cut, ask or keep is your call. " +
      "As placed the join plays “… there was a time ‖ where you would …”. Kept, it plays “… was a time where would where you would …”.");
  });

  it("applies a same-word join where Scarlet placed it when the model sends unsure joins to cut", async () => {
    const { tl, sources } = sameWordFixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, unsureJoins: "cut", cuts: [cut({ mediaId: "mic", fromWord: 4, toWord: 5 })] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(36 / 30, 5), review: false, appliedAsPlaced: true }] });
    if (plan.outcome !== "ready") return;
    // Applied, it is in the video: nothing marks it as a staged join.
    expect(plan.decisions[0]!.unheard).toBeUndefined();
    expect(plan.decisions[0]!.held).toBeUndefined();
    expect(dialogueGate(plan).decisions[0]).toMatchObject({ cut: 0, outcome: "cut",
      evidence: expect.stringContaining("Applied as placed, as unsureJoins asked: Placed from 1.2 s, where the first “where” begins") });
  });

  it("keeps a same-word join held when its placed start would cross the selection, whatever unsureJoins says", async () => {
    const { tl, sources } = sameWordFixture();
    // The selection starts after where the first “where” begins (1.2 s), so the start Scarlet found is outside it.
    const plan = await planDialogueCuts({ tl, localPauses: false, unsureJoins: "cut", anchor: { time: 1.21, end: 4 },
      cuts: [cut({ mediaId: "mic", fromWord: 4, toWord: 5 })] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining("would cross the selected range") }] });
    if (plan.outcome !== "ready") return;
    expect(plan.decisions[0]!.appliedAsPlaced).toBeUndefined();
    expect(dialogueGate(plan).decisions[0]).toMatchObject({ outcome: "review", evidence: expect.not.stringContaining("Applied as placed") });
  });

  it("leaves a range that keeps the first delivery playing twice as given, and says from where a cut takes it out", async () => {
    const { tl, sources } = sameWordFixture();
    // Given as the repeated “would” alone, with the voice in right after the cut, the range leaves “where ‖ where”
    // playing. Scarlet doesn't take the first “where” too: the model didn't name it.
    const repeat = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.43, end: 2.37 })] }, sources);
    expect(repeat.outcome).toBe("ready");
    if (repeat.outcome !== "ready") return;
    expect(repeat.decisions[0]!.start).toBeGreaterThan(1.4);
    expect(repeat.decisions[0]!.unheard).toBeUndefined();
    expect(dialogueGate(repeat).decisions[0]!.evidence).toContain("The range as given leaves the first “where” playing twice: the take says it again right after the cut. " +
      "A cut from 1.200 s takes it out too: the first “where” begins there, matched on its sound to the second, and the word before runs into it with no pause.");
    // Resent from those seconds, the cut starts on the matched start of the first “where”, as one named by its words does.
    const resent = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.2, end: 2.37 })] }, sources);
    expect(resent).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(36 / 30, 5), review: true, unheard: true }] });
  });

  it("meets an earlier join a cut stops a few frames short of, so no flash plays between them", async () => {
    // An earlier save joined mic 2.5 s to 3.0 s at 2.5 on the timeline. A cut of the quiet before that join stops 50 ms short of it.
    const { tl, sources } = laidOut([take(0, 2.5, 0), take(3, 5, 2.5)]);
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.3, end: 2.45, kind: "pause" })] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: 2.3, end: 2.5, review: false }] });
    if (plan.outcome === "ready") expect(dialogueGate(plan).decisions[0]!.evidence).toContain("The end met the join at 2.5 s: the 50 ms between would have played as a flash");
    // A staged review cut stopping a few frames short of an earlier join also meets it, keeping outcome "review".
    const reviewPlan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.3, end: 2.45, kind: "retake", decision: "review" })] }, sources);
    expect(reviewPlan).toMatchObject({ outcome: "ready", decisions: [{ start: 2.3, end: 2.5, review: true }] });
    if (reviewPlan.outcome === "ready") expect(dialogueGate(reviewPlan).decisions[0]).toMatchObject({
      outcome: "review",
      evidence: expect.stringContaining("The end met the join at 2.5 s: the 50 ms between would have played as a flash"),
    });
    // With a crossfade the two sounds overlap around the cut; the join is the middle of the overlap.
    const faded = laidOut([take(0, 2.5, 0), take(3, 5, 2.5), { track: 1, clip: makeMediaClip("mic", 0, 2.533, 0) }, { track: 1, clip: makeMediaClip("mic", 2.967, 5, 2.467) }]);
    faded.tl.tracks[1]!.clips = faded.tl.tracks[1]!.clips.slice(-2);
    expect(await planDialogueCuts({ tl: faded.tl, localPauses: false, cuts: [cut({ start: 2.3, end: 2.45, kind: "pause" })] }, faded.sources))
      .toMatchObject({ outcome: "ready", decisions: [{ start: 2.3, end: 2.5 }] });
    // Further off than a few frames, the footage between is the agent's to keep.
    const apart = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.27, end: 2.35, kind: "pause" })] }, sources);
    expect(apart).toMatchObject({ outcome: "ready", decisions: [{ start: 2.27, end: 2.35 }] });
  });

  it("closes 1–3 frame slivers between consecutive cuts in the same batch while respecting kept footage", async () => {
    const { tl, sources } = fixture();
    // Two applied cuts 2 frames (67 ms) apart close the sliver so no flash plays between them.
    const bothCut = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 2.8, kind: "pause" }), cut({ start: 2.8667, end: 3.1, kind: "pause" })] }, sources);
    if (bothCut.outcome !== "ready") throw new Error(bothCut.outcome);
    expect(bothCut.decisions[0]!.end).toBeCloseTo(2.8667, 6);
    expect(bothCut.decisions[1]!.start).toBeCloseTo(2.8667, 6);
    expect(dialogueGate(bothCut).decisions[0]!.evidence).toContain("The end met the neighboring cut");

    // Applied cut followed by a staged review cut 2 frames later: the review cut's start meets the applied cut so
    // rejecting the review cut preserves the footage while approving it leaves no flash.
    const cutThenReview = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 2.8, kind: "pause", decision: "cut" }), cut({ start: 2.8667, end: 3.1, kind: "pause", decision: "review" })] }, sources);
    if (cutThenReview.outcome !== "ready") throw new Error(cutThenReview.outcome);
    expect(cutThenReview.decisions[0]).toMatchObject({ start: 2.5, end: 2.8, review: false });
    expect(cutThenReview.decisions[1]).toMatchObject({ start: 2.8, end: 3.1, review: true });

    // Staged review cut followed by an applied cut 2 frames later: the review cut's end meets the applied cut.
    const reviewThenCut = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 2.8, kind: "pause", decision: "review" }), cut({ start: 2.8667, end: 3.1, kind: "pause", decision: "cut" })] }, sources);
    if (reviewThenCut.outcome !== "ready") throw new Error(reviewThenCut.outcome);
    expect(reviewThenCut.decisions[0]).toMatchObject({ start: 2.5, end: 2.8667, review: true });
    expect(reviewThenCut.decisions[1]).toMatchObject({ start: 2.8667, end: 3.1, review: false });

    // An explicit keep between the two cuts stops the sliver from closing.
    const keptBetween = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 2.8, kind: "pause" }),
      cut({ start: 2.8, end: 2.8667, kind: "pause", decision: "keep" }),
      cut({ start: 2.8667, end: 3.1, kind: "pause" })] }, sources);
    if (keptBetween.outcome !== "ready") throw new Error(keptBetween.outcome);
    expect(keptBetween.decisions.map(d => [d.start, d.end])).toEqual([[2.5, 2.8], [2.8667, 3.1]]);
  });

  it("returns a pause trim whose words either side are the same, the gap of a restart, as evidence on the saved trim", async () => {
    const { tl, sources } = fixture();
    // “count every single”, 1.5 s, “single pastry”: the trim leaves a quarter second and plays “single” twice.
    const said = [{ text: "count", start: .5, end: .8 }, { text: "every", start: .8, end: 1.1 }, { text: "single", start: 1.1, end: 1.5 },
      { text: "single", start: 3, end: 3.4 }, { text: "pastry", start: 3.4, end: 3.9 }];
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .1 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: said }) }];
    sources.words = async () => said;
    const trim = (keepRepeat?: string) => planDialogueCuts({ tl, localPauses: false,
      cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 2, leave: .25, keepRepeat })] }, sources);
    // Saved as asked, with the repeat on its gate line: whether the pause was a restart's is the model's call (rule 5).
    const { plan, line } = await whenSaved(trim());
    expect(plan.decisions).toMatchObject([{ review: false }]);
    expect(line).toMatchObject({ cut: 0, outcome: "cut", repeatAtJoin: { words: "single" },
      evidence: expect.stringContaining("The pause trim plays “single” twice") });
    // Named as meant, it isn't reported.
    expect((await whenSaved(trim("single"))).line?.repeatAtJoin).toBeUndefined();
  });

  it("saves an edit that leaves a single word doubled immediately after the cut, and says so", async () => {
    const { tl, sources } = fixture();
    const heard = ["Okay.", "Take", "two.", "the", "the", "answer."].map((text, i) => ({ text, start: .5 * i, end: .5 * i + .15 }));
    const rms = Array.from({ length: 250 }, (_, i) => heard.some(w => w.start <= i / 50 && i / 50 < w.end) ? .1 : .0005);
    sources.pages = () => [{ ...page, edges: joinEvidence(heard, { from: 0, to: 5, rms, peaks: rms, speechActivity: heard }) }];
    const plan = (end: number, keepRepeat?: string) => planDialogueCuts({ tl, localPauses: false,
      cuts: [cut({ start: .3, end, kind: "coaching", keepRepeat })] }, sources);
    expect((await whenSaved(plan(1.3))).line).toMatchObject({ outcome: "cut", pickupRepeat: { words: "the", side: "end" },
      evidence: expect.stringContaining("starts with “the” twice") });
    expect((await whenSaved(plan(1.8))).line?.pickupRepeat).toBeUndefined();
    expect((await whenSaved(plan(1.3, "the"))).line?.pickupRepeat).toBeUndefined();
  });

  it.each([
    { name: "across the join", asked: { kind: "filler", start: 1.95, end: 2.833, keepRepeat: "very" }, first: { start: 1.4, end: 1.8 }, second: { start: 85 / 30, end: 3.1 },
      said: [{ text: "very", start: 1.4, end: 1.8 }, { text: "um", start: 2.1, end: 2.4 }, { text: "very", start: 2.829, end: 3.1 }, { text: "good", start: 3.1, end: 3.5 }] },
    { name: "where the kept take starts", asked: { kind: "coaching", start: 1.6, end: 2.833, keepRepeat: "the" }, first: { start: 85 / 30, end: 2.95 }, second: { start: 3.3, end: 3.45 },
      said: [{ text: "Take", start: 1.8, end: 1.95 }, { text: "two.", start: 2.2, end: 2.4 }, { text: "the", start: 2.829, end: 2.95 }, { text: "the", start: 3.3, end: 3.45 }, { text: "answer.", start: 3.8, end: 4.1 }] },
  ] as const)("keeps words meant to repeat $name clear of the cut beside them", async ({ asked, said, first, second }) => {
    // The word is timed from 4 ms before the cut ends, and sounds from after it. The engine refuses a whole save for a removal
    // that reaches into footage marked to keep, by however little, and rounds a removal onto a frame that footage leaves free.
    const { tl, sources } = fixture();
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start + .01 <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .1 : .0005);
    sources.pages = () => [{ ...page, edges: joinEvidence([...said], { from: 0, to: 5, rms, peaks: rms, speechActivity: [...said] }) }];
    sources.words = async () => [...said];
    const { plan } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut(asked)] }, sources));
    const [removed] = plan.decisions;
    expect(removed!.end).toBe(2.833);
    expect(plan.kept.filter(k => k.start < removed!.end && removed!.start < k.end)).toEqual([]);
    expect(frameAlignedRemoval(removed!, 30, undefined, plan.kept)).toEqual(frameAlignedRemoval(removed!, 30));
    expect(plan.kept).toEqual([first, second]);
  });

  it("checks the surviving audio before saving even if both existing transcripts omit the extra word", async () => {
    const { tl, sources } = fixture();
    const recorded = [words[0]!, { start: 1.48, end: 1.64, text: "next" }, ...words.slice(1)];
    const windows: number[][] = [];
    sources.readKeptWords = async (mediaId, stream, from, to) => {
      expect([mediaId, stream]).toEqual(["mic", undefined]);
      windows.push([from, to]);
      return recorded.filter(w => w.start >= from && w.end <= to);
    };
    // The word no transcript has still sounds in the recording, so a cut typed after it starts in the quiet after it.
    const heard = [...voice, { start: 1.48, end: 1.64 }];
    const rms = Array.from({ length: 250 }, (_, i) => heard.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const sounding = () => [{ ...page, edges: joinEvidence(words, { from: 0, to: 5, peaks: rms, rms, speechActivity: voice }) }];
    sources.pages = sounding;
    const plan = (start: number, keepRepeat?: string) => planDialogueCuts({ tl, localPauses: false,
      cuts: [cut({ start, end: 3.2, keepRepeat })] }, sources);
    expect((await whenSaved(plan(1.7))).line).toMatchObject({ outcome: "cut", repeatAtJoin: { words: "next",
      before: { start: 1.48, end: 1.64 }, after: { start: 3.4, end: 3.86 } } });
    // The end went to the pace's place before the second “next”, and the audio that survives is read from there.
    expect(windows).toEqual([[0, 1.7], [100 / 30, 5]]);
    // A cut from before the extra word takes it out (levels that miss it too, so the start has quiet to sit in).
    sources.pages = () => [page];
    expect((await whenSaved(plan(1.45))).line?.repeatAtJoin).toBeUndefined();
    sources.pages = sounding;
    expect((await whenSaved(plan(1.7, "next"))).line?.repeatAtJoin).toBeUndefined();
  });

  it("uses the measured occurrence in its chosen clip when the transcript misses a saying", async () => {
    const { tl, sources } = fixture();
    const duplicate = makeMediaClip("mic", 0, 5, 5);
    tl.tracks[1]!.clips.push(duplicate);
    sources.words = async () => { throw new Error("The saved transcript merged the two deliveries"); };
    const short = { text: "go", start: 1.8, end: 1.9 };
    const ref = { clipId: duplicate.id, mediaId: "mic", words: [short] };
    const result = await resolveCutRange(tl, { occurrence: ref }, "cut", sources);
    expect(result).toMatchObject({ start: 6.8, end: 6.9, words: "go", problems: [expect.any(String), expect.any(String)] });
    await expect(resolveCutRange(tl, { occurrence: ref, start: 0, end: 1 }, "cut", sources)).rejects.toThrow("already identifies");
    // How long the join plays is not a second removal: it is taken as it is on a word reference.
    expect(await resolveCutRange(tl, { occurrence: ref, leave: .14 }, "cut", sources)).toMatchObject({ words: "go", wordRef: true });
  });

  it("reports an edge it moved onto a quiet frame, and doesn't count the cut as unchanged", async () => {
    const { tl, sources } = fixture();
    // “one”, a pause, “next”, a pause, “end” at 4.0 s. A start at 3.97 s would be saved on frame 120 (4.0 s), where “end” begins.
    const said = [{ start: 1, end: 1.4, text: "one" }, { start: 2.32, end: 2.8, text: "next" }, { start: 4, end: 4.5, text: "end" }];
    const rms = Array.from({ length: 250 }, (_, i) => (i >= 50 && i < 70) || (i >= 116 && i < 140) || (i >= 200 && i < 225) ? .12 : .001);
    sources.pages = () => [{ mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms,
      speechActivity: [{ start: 1, end: 1.4 }, { start: 2.32, end: 2.8 }, { start: 4, end: 4.5 }] }) }];
    sources.words = async () => said;
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 3.97, end: 4.9, leave: 1.2, voiceIn: .05 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    // With leave saying how long the pause before it plays, the start goes on the quiet frame before “end”.
    expect(plan.decisions[0]!.start).toBeCloseTo(119 / 30);
    expect(plan.decisions[0]!.review).toBe(false);
    const gate = dialogueGate(plan);
    expect(gate.unchangedCuts).toBe(0);
    expect(gate.decisions[0]).toMatchObject({ cut: 0, outcome: "cut", from: [3.97, 4.9] });
    // Without it the pause after “next” comes down to the pace: the cut starts as “next” (to 2.8 s) ends.
    const tight = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 3.97, end: 4.9 })] }, sources);
    if (tight.outcome !== "ready") throw new Error(tight.outcome);
    expect(tight.decisions[0]!.start).toBeCloseTo(85 / 30);
    expect(dialogueGate(tight).decisions[0]!.evidence).toContain("start moved 1.14 s earlier in its quiet, for the pause pace asks");
  });

  it("refuses a word reference the version plays twice, naming where it plays", async () => {
    const { tl, sources } = fixture();
    tl.tracks[1]!.clips.push(makeMediaClip("mic", 0, 5, 5));
    const refused = /^Word #1 “first” in mic plays 2 times on version draft, at 1\.800–2\.200 s, 6\.800–7\.200 s\. A word index can't say which: give the range to remove as start\/end in timeline seconds\.$/;
    await expect(resolveCutRange(tl, refs.word, "cut", sources)).rejects.toThrow(refused);
    await expect(planDialogueCuts({ tl, localPauses: false, cuts: [cut(refs.word)] }, sources)).rejects.toThrow(refused);
  });

  // The take plays whole at 0 unless named, and #1 (1.80–2.20 s of mic, midpoint 2.00) plays once more as below.
  it.each([
    { name: "a copy on the video track", takes: [take(0, 5, 0), take(0, 5, 5, 1, 0)], times: "1.800–2.200 s, 6.800–7.200 s" },
    { name: "a copy that overlaps it", takes: [take(0, 5, 0), take(0, 5, .1, 1, 0)], times: "1.800–2.200 s, 1.900–2.300 s" },
    { name: "a copy that starts it where it ends", takes: [take(0, 5, 0), take(0, 5, .4, 1, 0)], times: "1.800–2.200 s, 2.200–2.600 s" },
    ...[.5, 1, 2].map(s => ({ name: `a split copy at speed ${s}`, takes: [take(0, 5, 0, s), take(0, 2.8, 10, s), take(2.8, 5, 10 + 2.8 / s, s)],
      times: `${(1.8 / s).toFixed(3)}–${(2.2 / s).toFixed(3)} s, ${(10 + 1.8 / s).toFixed(3)}–${(10 + 2.2 / s).toFixed(3)} s` })),
    { name: "a split copy with a gap", takes: [take(0, 5, 0), take(0, 2.8, 10), take(2.8, 5, 13)], times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "a split copy with a change of speed", takes: [take(0, 5, 0), take(0, 2.8, 10), take(2.8, 5, 12.8, 2)], times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "a split copy across tracks", takes: [take(0, 5, 0), take(0, 2.8, 10, 1, 0), take(2.8, 5, 12.8)], times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "a copy joined to a later part of the take", takes: [take(0, 5, 0), take(0, 2.5, 10), take(2.9, 5, 12.5)], times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "two split copies", takes: [take(0, 2.8, 0), take(2.8, 5, 2.8), take(0, 2.8, 10), take(2.8, 5, 12.8)], times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "two coincident split copies", takes: [take(0, 5, 0), take(0, 2.8, 10), take(2.8, 5, 12.8), take(0, 2.8, 10, 1, 0), take(2.8, 5, 12.8, 1, 0)],
      times: "1.800–2.200 s, 11.800–12.200 s" },
    { name: "two copies at speed 2", takes: [take(0, 5, 0, 2), take(0, 5, 5, 2)], times: "0.900–1.100 s, 5.900–6.100 s" },
    { name: "a copy at speed 1.3 that starts it at the same time", takes: [take(0, 5, 0), take(0, 5, 1.8 - 1.8 / 1.3, 1.3, 0)], times: "1.800–2.108 s, 1.800–2.200 s" },
    { name: "copies at speeds .25 and .5", takes: [take(0, 2.8, 10, .25), take(0, 5, 12.5, .5, 0)], times: "16.100–16.900 s, 17.200–18.800 s" },
    { name: "a retake that plays it again", takes: [take(0, 2.5, 0), take(0, 5, 5)], times: "1.800–2.200 s, 6.800–7.200 s" },
    { name: "a copy that keeps only its middle", takes: [take(0, 5, 0), take(1.95, 2.1, 10)], times: "1.800–2.200 s, 10.000–10.150 s" },
    { name: "the head of an overlapping clip", takes: [take(0, 2.5, 0), take(1.5, 5, 2, 1, 0)], times: "1.800–2.200 s, 2.300–2.700 s" },
    { name: "a mix of a sound and audio pair, a copy under a millisecond off and a split at speed 2",
      takes: [take(0, 5, 0, 1, 0), take(0, 5, 0), take(0, 5, .0004), take(0, 2.8, 10, 2), take(2.8, 5, 11.4, 2)], times: "1.800–2.200 s, 10.900–11.100 s" },
    { name: "clips a little apart each, the first and the last apart", takes: [take(0, 5, 0), take(0, 5, .0009), take(0, 5, .0018)], times: "1.800–2.200 s, 1.802–2.202 s" },
    { name: "clips a little apart each, the middle one first on another track", takes: [take(0, 5, .0009, 1, 0), take(0, 5, 0), take(0, 5, .0018)],
      times: "1.800–2.200 s, 1.802–2.202 s" },
    { name: "a copy at speed 2 between two coincident copies", takes: [take(1.8, 5, 1.8, 1, 0), take(1.8, 5, 1.8, 2, 0), take(1.8, 5, 1.8)],
      times: "1.800–2.200 s, 1.800–2.000 s" },
  ])("refuses a word that plays again in $name, naming both times", async ({ takes, times }) => {
    const { tl, sources } = laidOut(takes);
    await expect(resolveCutRange(tl, refs.word, "cut", sources)).rejects.toThrow(`Word #1 “first” in mic plays 2 times on version draft, at ${times}. A word index can't say which`);
  });

  it.each([
    { name: "its last word plays twice though its first plays once", takes: [take(0, 5, 0), take(3, 5, 6)], error: "Word #2 “next” in mic plays 2 times on version draft, at 3.400–3.860 s, 6.400–6.860 s." },
    { name: "its first word plays twice though its last plays once", takes: [take(0, 5, 0), take(0, 1.5, 6)], error: "Word #0 “finish” in mic plays 2 times on version draft, at 1.000–1.380 s, 7.000–7.380 s." },
    { name: "all of it plays twice", takes: [take(0, 5, 0), take(0, 5, 5)], error: "Word #0 “finish” in mic plays 2 times on version draft, at 1.000–1.380 s, 6.000–6.380 s." },
  ])("refuses a range when $name", async ({ takes, error }) => {
    const { tl, sources } = laidOut(takes);
    await expect(resolveCutRange(tl, refs.range, "cut", sources)).rejects.toThrow(error);
  });

  it("places a word once under a thousand coincident clips, whole and split, and refuses it when one more plays elsewhere", async () => {
    const one = laidOut([take(0, 5, 10)]);
    const alone = [await resolveCutRange(one.tl, refs.word, "cut", one.sources), await resolveCutRange(one.tl, refs.range, "cut", one.sources)];
    const { tl, sources } = laidOut(Array.from({ length: 1000 }, () => [take(0, 5, 10, 1, 0), take(0, 2.8, 10), take(2.8, 5, 12.8)]).flat());
    expect([await resolveCutRange(tl, refs.word, "cut", sources), await resolveCutRange(tl, refs.range, "cut", sources)]).toEqual(alone);
    tl.tracks[1]!.clips.push(makeMediaClip("mic", 0, 5, 20));
    await expect(resolveCutRange(tl, refs.word, "cut", sources)).rejects.toThrow("plays 2 times on version draft, at 11.800–12.200 s, 21.800–22.200 s.");
  });

  it.each([
    { name: "a split", takes: [take(0, 2.8, 10), take(2.8, 5, 12.8)] },
    { name: "a split with a gap", takes: [take(0, 2.8, 10), take(2.8, 5, 13)] },
    { name: "a split with a change of speed", takes: [take(0, 2.8, 10), take(2.8, 5, 12.8, 2)] },
    { name: "a split across tracks", takes: [take(0, 2.8, 10, 1, 0), take(2.8, 5, 12.8)] },
    { name: "a join", takes: [take(0, 2.5, 10), take(2.9, 5, 12.5)] },
    { name: "the pieces in reverse order", takes: [take(2.8, 5, 0), take(0, 2.8, 10)] },
    { name: "a whole clip over a split one", takes: [take(0, 5, 10, 1, 0), take(0, 2.8, 10), take(2.8, 5, 12.8)] },
    { name: "two coincident split copies", takes: [take(0, 2.8, 10), take(2.8, 5, 12.8), take(0, 2.8, 10, 1, 0), take(2.8, 5, 12.8, 1, 0)] },
    { name: "a sliver of it elsewhere without its midpoint", takes: [take(0, 1.9, 0), take(0, 5, 10)] },
    { name: "a split a hair after its midpoint elsewhere", takes: [take(0, 2, 0), take(2.0000001, 5, 2), take(0, 5, 10)] },
    { name: "an overlapping clip that plays another word of the take", takes: [take(0, 5, 10), take(.8, 1.5, 11.9, 1, 0)] },
  ])("places a word once across $name", async ({ takes }) => {
    const { tl, sources } = laidOut(takes);
    expect(await resolveCutRange(tl, refs.word, "cut", sources)).toMatchObject({ spoken: { start: 11.8, end: 12.2 } });
  });

  it("places a word or a range once where it plays once around a split, a repeat or a gap inside it", async () => {
    let { tl, sources } = laidOut([take(0, 2, 0), take(2, 5, 2)]);
    expect(await resolveCutRange(tl, refs.word, "cut", sources)).toMatchObject({ spoken: { start: 2, end: 2.2 } });
    ({ tl, sources } = laidOut([take(0, 2, 0), take(2.0000001, 5, 2)]));
    await expect(resolveCutRange(tl, refs.word, "cut", sources)).rejects.toThrow("is not in version draft");
    ({ tl, sources } = laidOut([take(0, 2.5, 0), take(2.5, 5, 2.5)]));
    expect(await resolveCutRange(tl, refs.range, "cut", sources)).toMatchObject({ spoken: { start: 1, end: 3.86 } });
    // Only #1, inside the range, plays again; then #1 is not on the version at all.
    ({ tl, sources } = laidOut([take(0, 2.5, 0), take(1.5, 2.5, 2.5), take(2.5, 5, 3.5)]));
    expect(await resolveCutRange(tl, refs.range, "cut", sources)).toMatchObject({ spoken: { start: 1, end: 4.86 } });
    ({ tl, sources } = laidOut([take(0, 1.5, 0), take(3, 5, 1.5)]));
    expect(await resolveCutRange(tl, refs.range, "cut", sources)).toMatchObject({ spoken: { start: 1, end: 2.36 } });
  });

  it("places a word once where clips play it together or under a millisecond apart, float noise and trims included", async () => {
    const one = laidOut([take(0, 5, .00049999999999, 1, 0)]);
    const alone = [await resolveCutRange(one.tl, refs.word, "cut", one.sources), await resolveCutRange(one.tl, refs.range, "cut", one.sources)];
    for (const takes of [[take(0, 5, .00049999999999, 1, 0), take(0, 5, .00050000000001)], [take(0, 5, .00049999999999, 1, 0), take(0, 5, .0009)]]) {
      const { tl, sources } = laidOut(takes);
      expect([await resolveCutRange(tl, refs.word, "cut", sources), await resolveCutRange(tl, refs.range, "cut", sources)]).toEqual(alone);
    }
    let { tl, sources } = laidOut([take(1.95, 2.1, 4)]);
    const trimmed = await resolveCutRange(tl, refs.word, "cut", sources);
    ({ tl, sources } = laidOut([take(1.95, 2.1, 4, 1, 0), take(1.9, 2.2, 3.95)]));
    expect(await resolveCutRange(tl, refs.word, "cut", sources)).toEqual(trimmed);
  });

  it.each([
    { name: "a muted track", mute: (f: ReturnType<typeof fixture>) => { f.tl.tracks[0]!.muted = true; } },
    { name: "a disabled clip", mute: (f: ReturnType<typeof fixture>) => { f.tl.tracks[0]!.clips[0]!.enabled = false; } },
    { name: "a clip at no volume", mute: (f: ReturnType<typeof fixture>) => { (f.tl.tracks[0]!.clips[0] as MediaClip).volume = 0; } },
    { name: "a caption track", mute: (f: ReturnType<typeof fixture>) => { f.tl.tracks[0]!.kind = "caption"; } },
  ])("counts no copy of a word on $name", async ({ mute }) => {
    const f = fixture();
    const alone = [await resolveCutRange(f.tl, refs.word, "cut", f.sources), await resolveCutRange(f.tl, refs.range, "cut", f.sources)];
    f.tl.tracks[0]!.clips.push(makeMediaClip("mic", 0, 5, 5));
    mute(f);
    expect([await resolveCutRange(f.tl, refs.word, "cut", f.sources), await resolveCutRange(f.tl, refs.range, "cut", f.sources)]).toEqual(alone);
  });

  it("reports the fragment audible inside a real crossfade on a cut that applies, as on one held for the editor", async () => {
    const { tl, sources, scan } = partialWordFixture();
    (await sources.project()).media[0]!.duration = 5;
    const rms = Array<number>(250).fill(.2);
    sources.pages = () => [{ ...page, edges: joinEvidence(scan, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: 0, end: 5 }] }) }];
    const plan = (options: Partial<DialogueCutInput> = {}, others: DialogueCutInput[] = [], unsureJoins?: "cut") => planDialogueCuts({
      tl, localPauses: false, unsureJoins, cuts: [...others, cut({ start: 2, end: 3.2, ...options })] }, sources);
    // Applied as placed, the join plays the fragment: saved as asked, with what it plays on the cut's gate line.
    const found = { outcome: "cut", partialWordRepeat: { side: "start", word: "it", heard: "i" },
      evidence: expect.stringContaining("The outgoing audio plays “i” from a cut-off “it” beside another “it”. Saved as you placed it") };
    expect((await whenSaved(plan({}, [], "cut"))).line).toMatchObject(found);
    expect((await whenSaved(plan({ kind: "coaching" }, [cut({ start: .3, end: .7, kind: "coaching" })], "cut"), 1)).line).toMatchObject(found);
    // Held for the editor, it plays only once they have heard it: evidence on the held cut, which still reaches them.
    // Refused, a held retake left the line playing twice with no one asked (reimann 2, 2026-11-23).
    const fragment = "As staged, the outgoing audio plays “i” from a cut-off “it” beside another “it”.";
    const held = await plan();
    expect(held).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining(fragment) }] });
    if (held.outcome !== "ready") throw new Error(held.outcome);
    expect(dialogueGate(held).decisions).toContainEqual(expect.objectContaining({ cut: 0, outcome: "review", evidence: expect.stringContaining(fragment) }));
    expect(await plan({ kind: "coaching" }, [cut({ start: .3, end: .7, kind: "coaching" })]))
      .toMatchObject({ outcome: "ready", decisions: [{}, { review: true, held: expect.stringContaining(fragment) }] });
    expect(await plan({ keepRepeat: "it" })).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.not.stringContaining(fragment) }] });
    expect(await plan({ decision: "review" })).toMatchObject({ outcome: "ready" });
    // A production aside with no quiet at its edges waits for audition like a retake, so beside a staged neighbor both
    // wait, and the edge at 2 s is no join.
    expect(await plan({ kind: "coaching" }, [cut({ start: 1.2, end: 2, kind: "coaching", decision: "review" })]))
      .toMatchObject({ outcome: "ready", decisions: [{ review: true }, { review: true }] });
    sources.crossfadeFrames = 0;
    expect(await plan()).toMatchObject({ outcome: "ready" });
  });

  it("measures a production aside given in seconds without its quote, and holds one that ends in continuous speech", async () => {
    const { tl, sources, scan } = partialWordFixture();
    (await sources.project()).media[0]!.duration = 5;
    const rms = Array<number>(250).fill(.2);
    sources.pages = () => [{ ...page, edges: joinEvidence(scan, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: 0, end: 5 }] }) }];
    const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2, end: 3.2, kind: "coaching", keepRepeat: "it" })] }, sources);
    expect(planned).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining("The start is in sound") }] });
  });

  it.each([
    ["ends", { start: 2.5, end: 3.6 }, "next", "the end could move 0.23 s earlier"],
    ["starts", { start: 2.05, end: 3.2 }, "first", "the start could move 0.25 s later"],
  ])("holds a production aside given in seconds that %s inside a word, also with unsureJoins, and says where its edge could go", async (_edge, range, word, move) => {
    for (const unsureJoins of [undefined, "cut"] as const) {
      const { tl, sources } = fixture();
      const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, unsureJoins, cuts: [cut({ ...range, kind: "coaching" })] }, sources));
      const held = expect.stringMatching(new RegExp(`^A boundary falls inside “${word}”\\. The edges stay as given: .*${move}, to [\\d.]+ s, into the pause to preserve “${word}”`));
      expect(plan.decisions).toMatchObject([{ ...range, review: true, inWord: true, held }]);
      expect(line).toMatchObject({ outcome: "review", evidence: held });
    }
  });

  it("says where the start of a production aside given in seconds could go when its end is in running speech, not that it moved", async () => {
    const said = [[.5, 1.1, "hello"], [2, 2.6, "alpha"], [2.6, 3.2, "beta"], [3.2, 3.8, "gamma"], [4.3, 4.7, "end"]].map(([start, end, text]) => ({ start, end, text }) as typeof words[number]);
    const voice = [{ start: .5, end: 1.1 }, { start: 1.6, end: 3.8 }, { start: 4.3, end: 4.7 }];
    const rms = Array.from({ length: 250 }, (_, i) => voice.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    for (const end of [3.2, 2.9]) {
      const { tl, sources } = fixture(), range = { start: 1.7, end };
      sources.words = async () => said;
      sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: voice }) }];
      const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ ...range, kind: "coaching" })] }, sources));
      const given = "The edges stay as given: the start could move 0.60 s earlier, to 1.1 s,";
      expect(plan.decisions).toMatchObject([{ ...range, review: true, held: expect.stringMatching(new RegExp(`^${given}.* As placed the join plays “`)) }]);
      expect(plan.decisions[0]!.held).not.toMatch(/moved|Adjusted/);
      expect(line.evidence).toContain(given);
    }
  });

  it("keeps an indexed assembly when the repeated fragment is audible only in a centered crossfade", async () => {
    const { sources, scan } = partialWordFixture();
    const project = await sources.project();
    const mic = project.media[0]!;
    mic.duration = 5;
    const speech = [{ start: 1.4, end: 1.96 }, { start: 2.02, end: 2.2 }, ...scan.slice(2)];
    const rms = Array.from({ length: 250 }, (_, i) => speech.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .2 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(scan, { from: 0, to: 5, rms, peaks: rms, speechActivity: speech }) }];
    const keep = [{ fromWord: 0, toWord: 0 }, { fromWord: 2, toWord: 3 }];
    const straight = await firstCutRanges(keep, project.id, mic, { ...sources, crossfadeFrames: 0 });
    expect(straight.ranges[0]!.end).toBeLessThan(2.012);
    expect(straight.ranges[1]!.start).toBeGreaterThan(2.04);
    await expect(firstCutRanges(keep, project.id, mic, sources)).resolves.toEqual(straight);
  });

  it("checks an isolated indexed keep against the audio and accepts the same footage as an explicit picture hold", async () => {
    const { sources } = fixture();
    const project = await sources.project();
    const mic = { ...project.media[0]!, duration: 5 };
    // The transcript puts the middle word in room tone. The voice resumes with the next take.
    const spoken = [words[0]!, { start: 3.24, end: 3.86 }];
    const rms = Array.from({ length: 250 }, (_, i) =>
      spoken.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .15 : .0004);
    sources.pages = () => [{ ...page, edges: joinEvidence(words, { from: 0, to: 5, rms, peaks: rms, speechActivity: spoken }) }];
    const before = { start: 0, end: 1.45, fromWord: 0, toWord: 0 };
    const middle = { start: 1.94, end: 2.22 };
    const after = { start: 3.2, end: 5, fromWord: 2, toWord: 2 };
    await expect(firstCutRanges([before, { ...middle, fromWord: 1, toWord: 1 }, after], project.id, mic, sources))
      .rejects.toThrow(/first.*dBFS/s);
    const pictureHold = await firstCutRanges([before, middle, after], project.id, mic, sources);
    expect(pictureHold.ranges[1]).toMatchObject(middle);
  });

  it("lists every indexed keep that doesn't play its words in one refusal, with where each was placed", async () => {
    const { sources } = fixture();
    const project = await sources.project();
    const mic = { ...project.media[0]!, duration: 5 };
    // “finish” ends at 1.38 and “first” is said 1.8–2.2: the first two keeps stop before their words' middles.
    const keep = [{ start: 0, end: 1.1, fromWord: 0, toWord: 0 }, { start: 1.5, end: 1.9, fromWord: 1, toWord: 1 }, { start: 3.2, end: 5, fromWord: 2, toWord: 2 }];
    const refused = await firstCutRanges(keep, project.id, mic, sources).catch(err => err);
    expect(refused).toBeInstanceOf(KeepsNeedRevision);
    expect(refused).toMatchObject({ buildable: true, issues: [expect.stringMatching(/^keep\[0\] .*#0–#0/), expect.stringMatching(/^keep\[1\] .*#1–#1/)],
      ranges: [{ start: 0, end: 1.1 }, { start: 1.5, end: 1.9 }, { start: 3.2, end: 5 }] });
    expect(refused.message).toMatch(/keep\[0\].*\n.*keep\[1\].*\n.*correct each one/s);
    // A keep that runs past the recording can't be assembled, so nothing is built to measure.
    await expect(firstCutRanges([keep[0]!, { ...keep[2]!, end: 6 }], project.id, mic, sources)).rejects.toMatchObject({ buildable: false });
  });

  it("applies a join in running speech as placed when the agent says so, but never an edge inside a sounding word", async () => {
    const { tl, sources, scan } = partialWordFixture();
    (await sources.project()).media[0]!.duration = 5;
    sources.crossfadeFrames = 0;
    const rms = Array<number>(250).fill(.2);
    sources.pages = () => [{ ...page, edges: joinEvidence(scan, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: 0, end: 5 }] }) }];
    // 2 s and 3.2 s fall between the scan's words; 1.6 s is inside “set”.
    const plan = (start: number) => planDialogueCuts({ tl, localPauses: false, unsureJoins: "cut", cuts: [cut({ start, end: 3.2 })] }, sources);
    expect(await plan(1.95)).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
    // An edge inside “set” stays held for the agent to settle, with what Scarlet measured, marked inWord so a clean replacement isn't blocked.
    expect(await plan(1.6)).toMatchObject({ outcome: "ready", decisions: [{ review: true, inWord: true, held: expect.stringContaining("inside “set”") }] });
  });

  it("checks an automatically staged cut with unrelated words without decoding new audio", async () => {
    const { tl, sources } = fixture();
    const rms = Array<number>(250).fill(.2);
    sources.pages = () => [{ ...page, edges: joinEvidence(words, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: 0, end: 5 }] }) }];
    let reads = 0;
    sources.readKeptWords = async () => { reads++; return []; };
    expect(await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: .5, end: 4.5 })] }, sources))
      .toMatchObject({ outcome: "ready", decisions: [{ review: true }] });
    expect(reads).toBe(0);
  });

  it("catches both copies of a pickup on the kept side of a production cut even when the transcript drops one", async () => {
    const { tl, sources } = fixture();
    const tokens = ["Okay.", "Pack", "up.", "Let's", "go,", "let's", "go", "outside."];
    const scan = tokens.map((text, i) => ({ text, start: .5 * i, end: .5 * i + .15 }));
    const rms = Array.from({ length: 250 }, (_, i) => scan.some(w => w.start <= i / 50 && i / 50 < w.end) ? .1 : .0005);
    sources.pages = () => [{ ...page, edges: joinEvidence(scan, { from: 0, to: 5, rms, peaks: rms, speechActivity: scan }) }];
    sources.words = async () => scan.filter((_, i) => i !== 5 && i !== 6);
    const coaching = cut({ start: .3, end: 1.3, kind: "coaching" });
    const plan = (...cuts: DialogueCutInput[]) => planDialogueCuts({ tl, cuts, localPauses: false }, sources);
    const pickup = { words: "Let's go", side: "end", first: { start: 1.5, end: 2.15 }, second: { start: 2.5, end: 3.15 } };
    const reported = async (...cuts: DialogueCutInput[]) => (await whenSaved(plan(...cuts))).line?.pickupRepeat;
    expect(await reported(coaching)).toMatchObject(pickup);
    expect(await reported({ ...coaching, end: 2.3 })).toBeUndefined();
    expect(await reported({ ...coaching, keepRepeat: ["Let's go"] })).toBeUndefined();
    expect(await reported(coaching, cut({ start: 1.45, end: 2.2, decision: "keep" }))).toBeUndefined();
    expect(await reported(coaching, cut({ start: 2.3, end: 3.3 }))).toBeUndefined();
    // The same restart ending before an outgoing edge.
    expect(await reported({ ...coaching, start: 3.3, end: 4.6 })).toMatchObject({ ...pickup, side: "start" });
    expect(await reported({ ...coaching, decision: "review" })).toBeUndefined();
  });

  it("saves a retake that doubles its opening word and returns it to the agent, with both timings from the scan", async () => {
    const { tl, sources } = fixture();
    const heard = [
      { start: .2, end: .6, text: "done." }, { start: .8, end: 1, text: "Next," },
      { start: 1.6, end: 1.8, text: "next" }, { start: 2, end: 2.4, text: "attempt." },
      { start: 3.5, end: 3.75, text: "next" }, { start: 3.9, end: 4.2, text: "stop." },
    ];
    const saved = [heard[0]!, { ...heard[1]!, end: 1.8 }, ...heard.slice(3)];
    const rms = Array.from({ length: 250 }, (_, i) => heard.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .1 : .0005);
    const reading = { ...page, edges: joinEvidence(heard, { from: 0, to: 5, rms, peaks: rms, speechActivity: heard }) };
    sources.pages = () => [reading];
    sources.words = async () => saved;
    const plan = (...cuts: DialogueCutInput[]) => planDialogueCuts({ tl, cuts, localPauses: false }, sources);
    const retake = cut({ start: 1.2, end: 3.3 });
    const twice = { words: "Next", before: { start: .8, end: 1 }, after: { start: 3.5, end: 3.75 } };
    const reported = async (cuts: DialogueCutInput[], at = 0) => (await whenSaved(plan(...cuts), at)).line?.repeatAtJoin;
    expect(await whenSaved(plan(retake))).toMatchObject({ plan: { decisions: [{ review: false }] },
      line: { outcome: "cut", repeatAtJoin: twice, evidence: expect.stringContaining("The join plays “Next” twice") } });
    expect(await reported([{ ...retake, keepRepeat: "attempt" }])).toMatchObject(twice);
    expect(await reported([{ ...retake, keepRepeat: "next!" }])).toBeUndefined();
    // A staged cut has not made this join.
    expect(await reported([{ ...retake, decision: "review" }])).toBeUndefined();
    // Two touching cuts make one join, reported on the first; removing the first saying as well resolves it.
    expect(await reported([{ ...retake, end: 2.7 }, cut({ kind: "coaching", start: 2.7, end: 3.3 })])).toMatchObject(twice);
    expect(await reported([cut({ kind: "coaching", start: .7, end: 1.2 }), retake], 1)).toBeUndefined();
  });

  it("reports on a cut held for the editor that its join would play a phrase twice", async () => {
    // Said: “in which it is a fraction, in which it is about a half”, in running speech. The pass named “is … in”, so
    // the call it left held played “in which it ‖ which it is about”, and reached the editor unchecked (ant crash,
    // 2026-11-21). The model settles a held cut, so this is evidence for it, not a refusal.
    const { tl, sources } = fixture();
    const said = ["in", "which", "it", "is", "a", "fraction", "in", "which", "it", "is", "about", "half"]
      .map((text, i) => ({ text, start: .2 + .3 * i, end: .2 + .3 * i + .28 }));
    const rms = Array<number>(250).fill(.2);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: 0, end: 5 }] }) }];
    sources.words = async () => said;
    const plan = (...cuts: DialogueCutInput[]) => planDialogueCuts({ tl, cuts, localPauses: false }, sources);
    const wrong = cut({ mediaId: "mic", fromWord: 3, toWord: 6 });
    const twice = "As staged, the join plays “which it” twice";
    const planned = await plan(wrong);
    expect(planned).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining(twice) }] });
    if (planned.outcome !== "ready") throw new Error(planned.outcome);
    expect(dialogueGate(planned).decisions).toEqual([expect.objectContaining({ cut: 0, outcome: "review", evidence: expect.stringContaining(twice) })]);
    // Said on purpose, it isn't reported.
    expect(await plan({ ...wrong, keepRepeat: "which it" })).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.not.stringContaining(twice) }] });
    // The whole first try: the join plays the line once.
    expect(await plan(cut({ mediaId: "mic", fromWord: 0, toWord: 5 }))).toMatchObject({ outcome: "ready" });
  });

  it("narrows a retake whose edges fall on speech, stages it for review and reports the change", async () => {
    const { tl, sources, measured } = fixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 1.15, end: 3.6 }), cut({ start: 4.2, end: 4.6, kind: "pause" }), cut({ start: 4.7, end: 4.9, kind: "pause", decision: "keep" }),
    ] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(measured.map(m => m.t)).toEqual([1.15, 3.6, 4.2, 4.6]);
    expect(plan.decisions).toHaveLength(2);
    const [retake, pause] = plan.decisions;
    expect(retake).toMatchObject({ review: true, kind: "retake", originalRange: { start: 1.15, end: 3.6 } });
    expect(retake!.start).toBeGreaterThan(1.44);
    expect(retake!.end).toBeLessThan(3.4);
    expect(pause).toEqual({ start: 4.2, end: 4.6, reason: "Earlier take.", review: false, kind: "pause", originalRange: undefined });
    const gate = dialogueGate(plan);
    expect(gate.unchangedCuts).toBe(1);
    expect(gate.decisions).toEqual([expect.objectContaining({ cut: 0, asked: "cut", outcome: "review", from: [1.15, 3.6] })]);
  });

  it("applies a cut it can't join cleanly as placed, with its evidence, when the model asks it to", async () => {
    const { tl, sources } = fixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, unsureJoins: "cut", cuts: [cut({ start: 1.15, end: 3.6 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [retake] = plan.decisions;
    expect(retake).toMatchObject({ review: false, kind: "retake" });
    expect(retake!.start).toBeGreaterThan(1.44);
    expect(retake!.end).toBeLessThan(3.4);
    expect(dialogueGate(plan).decisions).toEqual([expect.objectContaining({ cut: 0, asked: "cut", outcome: "cut",
      evidence: expect.stringMatching(/^Applied as placed, as unsureJoins asked: /) })]);
  });

  it("keeps a staged repair inside its original range when an edge moves outward into a pause", async () => {
    const { tl, sources } = fixture();
    // The start clips "first" by 10 ms with quiet just before it; the end sits in "next", too far to snap.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.81, end: 3.6 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [d] = plan.decisions;
    expect(d!.start).toBeLessThan(1.8);
    expect(d!.originalRange).toEqual({ start: d!.start, end: 3.6 });
    // The engine rejects the whole submission when one repair falls outside its original range.
    expect(DialogueCutsRequest.safeParse({ fromVersion: "v1", description: "Plan", cuts: plan.decisions }).success).toBe(true);
  });

  it("keeps a measured repair and its restorable range inside the selection and clear of protected footage", async () => {
    const { tl, sources } = fixture();
    const retake = cut({ start: 1.81, end: 3.6 });
    const selection = { time: 1.81, end: 4 };
    for (const plan of [
      await planDialogueCuts({ tl, localPauses: false, anchor: selection, cuts: [retake] }, sources),
      await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.6, end: 1.81, picture: "protect" }), retake] }, sources),
    ]) {
      if (plan.outcome !== "ready") throw new Error(plan.outcome);
      expect(plan.decisions).toEqual([expect.objectContaining({ start: 1.81, end: 3.6, review: true, originalRange: undefined })]);
      expect(dialogueGate(plan).decisions[0]?.evidence).toMatch(/measured edge would cross/);
    }
  });

  it("holds an edge it moved at the range beside it, so adjoining cuts never overlap", async () => {
    const { tl, sources } = fixture();
    // A pause cut ends where a retake cut starts. The retake's start clips "first", and the quiet before it lies in the pause.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.45, end: 1.81, kind: "pause" }), cut({ start: 1.81, end: 3.6 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [pause, retake] = plan.decisions;
    // The pause's start, 10 ms after “finish”, goes onto the quiet 0.05 s after it, on a frame. Its end stays with the retake it meets.
    expect(pause).toMatchObject({ start: expect.closeTo(45/30, 5), end: 1.81, review: false });
    // Alone, this retake's start moves out to before 1.8 s (the test above). Here it stays where the pause ends.
    expect(retake).toMatchObject({ start: 1.81, review: true });
    expect(retake!.originalRange!.start).toBe(1.81);
    expect(DialogueCutsRequest.safeParse({ fromVersion: "v1", description: "Plan", cuts: plan.decisions }).success).toBe(true);
    expect(dialogueGate(plan).decisions).toEqual([expect.objectContaining({ cut: 0, outcome: "cut", range: [1.5, 1.81] }),
      expect.objectContaining({ cut: 1, outcome: "review", evidence: expect.stringContaining("Held at the neighboring range at 1.81 s.") })]);
  });

  it("trims a pause named by the word it follows down to the beat, and to the length the agent asks", async () => {
    const { tl, sources } = fixture();
    // “first” ends at 2.2 s and “next” starts at 3.4 s: the pause plays 1.2 s.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .25 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(plan.decisions).toEqual([expect.objectContaining({ start: 2.4, end: 3.333, kind: "pause", review: false })]);
    expect(dialogueGate(plan).decisions).toEqual([expect.objectContaining({ cut: 0, words: "pause after “first”", outcome: "cut", range: [2.4, 3.33] })]);
    // The model chooses a shorter or longer beat at this join.
    const tight = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .15 })] }, sources);
    const asked = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .6 })] }, sources);
    if (tight.outcome !== "ready" || asked.outcome !== "ready") throw new Error("not ready");
    expect(tight.decisions[0]).toMatchObject({ start: 2.3, end: 3.333 });
    expect(asked.decisions[0]!.end - asked.decisions[0]!.start).toBeCloseTo(.6);
    // The sound of “first” runs to 2.26 s, past its timing: the edge waits for the quiet rather than clip it.
    expect(tight.decisions[0]!.start).toBeGreaterThanOrEqual(2.26 + .03 - 1e-9);
    // The model says how soon the voice comes in after the cut, too: the pause plays as long, and the cut moves in it.
    const voiceIn = async (seconds: number) => {
      const held = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .4, voiceIn: seconds })] }, sources);
      if (held.outcome !== "ready") throw new Error(held.outcome);
      return held.decisions[0]!;
    };
    expect(await voiceIn(.03)).toMatchObject({ start: 2.567, end: 3.367 });
    expect(await voiceIn(.2)).toMatchObject({ start: 2.4, end: 3.2 });
  });

  it("trims a pause to the length the agent asks as it plays, at the clip's speed", async () => {
    const { tl, sources } = fixture();
    const atSpeed = (speed: number) => { tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { speed })]; };
    // What the pause after #afterWord still plays, word to word on the timeline. Each edge sits on a 1/30 s frame, given to the millisecond.
    const withinFrame = (got: number, want: number) => expect(Math.abs(got - want)).toBeLessThanOrEqual(1 / 30 + .001);
    const left = async (speed: number, afterWord: number, leave?: number) => {
      atSpeed(speed);
      const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord, leave: leave ?? .25 })] }, sources);
      if (plan.outcome !== "ready") throw new Error(plan.outcome);
      const [pause] = plan.decisions;
      return (words[afterWord + 1]!.start - words[afterWord]!.end) / speed - (pause!.end - pause!.start);
    };
    // “first” to “next” is 1.2 s in the recording: 0.6 s at 2x, 2.4 s at 0.5x. Each comes down to 0.4 s as heard.
    for (const speed of [.5, 1, 1.2, 1.5, 2]) withinFrame(await left(speed, 1, .4), .4);
    // Without leave, the beat is what plays, too.
    withinFrame(await left(2, 1), .25);
    // At 0.5x the beat is 0.125 s of the recording, and its start waits for the quiet after “first” (sound to 2.26 s):
    // the pause plays a little longer than the beat rather than clip the word.
    const slow = await left(.5, 1);
    expect(slow).toBeGreaterThanOrEqual(.25 - 1 / 30);
    expect(slow).toBeLessThanOrEqual(.32);
    // “finish” to “first” is 0.42 s in the recording, shorter than the 0.5 s asked, but it plays 0.84 s at 0.5x.
    withinFrame(await left(.5, 0, .5), .5);
    // The pause's length before the trim is reported as it plays.
    atSpeed(2);
    await expect(resolveCutRange(tl, { mediaId: "mic", afterWord: 1, leave: .4 }, "cut", sources)).resolves.toMatchObject({ plays: .6, source: { start: 2.9, end: 3.3 } });
  });

  it("places a range in seconds by the pause leave asks for, in the quiet either side, and by the pace without it", async () => {
    // “finish” [1–1.38] sounds to 1.44, “first” 1.8–2.26, “next” from 3.4. A retake of “first” typed in seconds.
    const { tl, sources } = fixture();
    const plan = async (c: Partial<DialogueCutInput>) => {
      const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.5, end: 2.9, ...c })] }, sources);
      if (planned.outcome !== "ready") throw new Error(planned.outcome);
      return planned;
    };
    // Without leave the pace places both edges, as it does for named words: typed, the join played 0.5 s of quiet
    // between the cut and “next”. A cut typed from a word's start left the 0.7 s pause before it playing (2026-11-28).
    const unasked = await plan({});
    expect(unasked.decisions[0]).toMatchObject({ review: false });
    expect(unasked.decisions[0]!.start).toBeLessThan(1.5 + 1e-6);
    expect(unasked.decisions[0]!.start).toBeGreaterThan(1.44);
    expect(unasked.decisions[0]!.end).toBeGreaterThan(3.3);
    expect(unasked.decisions[0]!.end).toBeLessThan(3.4);
    expect(dialogueGate(unasked).decisions[0]!.evidence).toContain("in its quiet, for the pause pace asks (leave keeps more)");
    // A range typed inside one pause takes out part of that pause. How much stays is the model's: it stays as typed.
    expect((await plan({ start: 2.5, end: 3 })).decisions[0]).toMatchObject({ start: 2.5, end: 3, review: false });
    // With leave, the quiet either side comes down to it: 0.19 s after “finish” and 0.06 s before “next”, on frames.
    const paced = await plan({ leave: .25, voiceIn: .06 });
    expect(paced.decisions[0]).toMatchObject({ review: false });
    expect(paced.decisions[0]!.start).toBeCloseTo(49 / 30, 6);
    expect(paced.decisions[0]!.end).toBeCloseTo(100 / 30, 6);
    expect(dialogueGate(paced).decisions[0]!.evidence).toContain("start moved 0.13 s later in its quiet, for the pause leave asks");
    expect(dialogueGate(paced).decisions[0]!.evidence).toContain("end moved 0.43 s later in its quiet");
    // The pace the skill asks for splits it: without voiceIn, its before plays after the cut and the rest before it.
    sources.pace = { after: .14, before: .03 };
    const tight = await plan({ leave: .1 });
    expect(tight.decisions[0]!.start).toBeCloseTo(45 / 30, 6);
    expect(tight.decisions[0]!.end).toBeCloseTo(101 / 30, 6);
  });

  it("places a cut under music, or under a second mic with no transcript, as it does with the voice alone", async () => {
    // Typed from where the transcript ends “first”, which sounds 60 ms longer, to 40 ms inside “next”. With music there,
    // which has no words, both edges read as unmeasured: the cut applied as typed and clipped both words, and its gate
    // line gave the music as the sound it takes out.
    const plan = async (asked: DialogueCutInput, second?: TimeRange[]) => {
      const { tl, sources } = second ? await withSecond(() => .12, second) : fixture();
      const { plan } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [asked] }, sources));
      return { decisions: plan.decisions, gate: dialogueGate(plan) };
    };
    const typed = cut({ start: 2.2, end: 3.44 });
    const [placed] = (await plan(typed)).decisions;
    expect(placed!.review).toBe(false);
    expect(placed!.start).toBeGreaterThan(2.26);
    expect(placed!.end).toBeLessThan(3.4);
    // With `leave`, the start goes on into the pause to keep more of it, whatever the second recording plays there.
    for (const asked of [typed, cut({ start: 2.2, end: 3.44, leave: .3 }), cut(refs.word)]) {
      const alone = await plan(asked);
      // Music with no voice in it, a second mic that hears the voice, and music the detector takes for a voice throughout.
      for (const heard of [[], voice, [{ start: 0, end: 5 }]]) expect(await plan(asked, heard)).toEqual(alone);
    }
  });

  it("places the edge the talk sounds at under music, and leaves one where it is quiet or isn't playing as given", async () => {
    // Nothing can place that other edge under the music. That kept both as typed, the one inside a word too, and it is no
    // reason to hold the cut. The speech detector takes most music for a voice, so it is tried with and without one.
    const plan = async (takes: Take[], range: TimeRange, heard?: TimeRange[]) => {
      const { tl, sources } = await withSecond(() => .12, heard ?? []);
      tl.tracks[1]!.clips = takes.map(t => t.clip);
      if (!heard) tl.tracks[0]!.clips = [];
      const { plan: { decisions: [decision] }, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut(range)] }, sources));
      return { ...decision!, evidence: line?.evidence };
    };
    for (const [takes, range, side, other] of [
      [[take(0, 5, 0)], { start: 2.2, end: 3.1 }, "start", "end"],
      [[take(0, 5, 0)], { start: 1.6, end: 3.44 }, "end", "start"],
      // From, or up to, a join the talk already has.
      [[take(0, 1.6, 0), take(1.7, 5, 1.6)], { start: 1.6, end: 3.34 }, "end", "start"],
      [[take(0, 2.8, 0), take(3, 5, 2.8)], { start: 2.2, end: 2.8 }, "start", "end"],
      // From where only the music plays.
      [[take(0, 1.6, 0), take(2.3, 5, 2.2)], { start: 1.9, end: 3.34 }, "end", "start"],
    ] as Array<[Take[], TimeRange, "start" | "end", "start" | "end"]>) {
      const alone = await plan(takes, range);
      expect(Math.abs(alone[side] - range[side])).toBeGreaterThan(.03);
      for (const heard of [[], [{ start: 0, end: 5 }]]) expect(await plan(takes, range, heard)).toMatchObject({
        [side]: alone[side], [other]: range[other], review: false, evidence: expect.stringContaining(`The ${other} stays as given.`) });
    }
  });

  it("leaves a cut typed where the talk is quiet, or isn't playing, as typed under music, and says so", async () => {
    // Moving an edge in quiet, for the pause its join plays, takes out or keeps only quiet. Under music it is more than that.
    const plan = async (takes: Take[], asked: Partial<DialogueCutInput>, heard: TimeRange[]) => {
      const { tl, sources } = await withSecond(() => .12, heard);
      tl.tracks[1]!.clips = takes.map(t => t.clip);
      return whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut(asked)] }, sources));
    };
    for (const [takes, asked] of [
      [[take(0, 5, 0)], { start: 1.6, end: 3.1 }],
      [[take(0, 5, 0)], { start: 1.6, end: 3.1, leave: .3 }],
      [[take(0, 1.6, 0), take(1.7, 2.8, 1.6), take(3, 5, 2.7)], { start: 1.6, end: 2.7 }],
    ] as Array<[Take[], TimeRange & { leave?: number }]>) for (const heard of [[], [{ start: 1.5, end: 1.75 }], [{ start: 0, end: 5 }]]) {
      const { plan: { decisions }, line } = await plan(takes, asked, heard);
      expect(decisions).toMatchObject([{ start: asked.start, end: asked.end, review: false }]);
      expect(line!.evidence).toContain("The scan lacks the voice activity or word timings to place this edge. Saved as you placed it.");
    }
  });

  it("leaves a typed edge where it is while someone who can't be placed talks through the voice's pause, and says so", async () => {
    // The mic is quiet from 2.26 s to 3.4 s. A guest talks there from 2.5 s to 3.2 s, in a room that is loud around them.
    const said = { start: 2.5, end: 3.2 };
    const plan = async (range: TimeRange, talk: TimeRange[], read: typeof words) => {
      const { tl, sources } = await withSecond(t => t >= 2.1 && t < 3.6 ? .12 : .001, talk, read);
      return whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut(range)] }, sources));
    };
    // Heard with no transcript, or read where no voice activity was found.
    for (const [talk, read] of [[[said], []], [[], [{ ...said, text: "so" }]]] as Array<[TimeRange[], typeof words]>) {
      const during = await plan({ start: 2.9, end: 4.5 }, talk, read);
      expect(during.plan.decisions).toMatchObject([{ start: 2.9, end: 4.5, review: false }]);
      expect(during.line!.evidence).toContain("The scan lacks the voice activity or word timings to place this edge. Saved as you placed it.");
      expect((await plan({ start: 3.3, end: 4.5 }, talk, read)).plan.decisions).toMatchObject([{ start: 3.3, end: 4.5, review: false }]);
      expect((await plan({ start: 1.5, end: 2.4 }, talk, read)).plan.decisions).toMatchObject([{ start: 1.5, end: 2.4, review: false }]);
      // From just inside a word, an edge goes onto the mic's pause beside it, and no further than what the guest says there.
      // Placed for that pause alone, the start goes back to 2.37 s and the end on to 3.33 s, and what they said goes too.
      const [from] = (await plan({ start: 3.45, end: 4.5 }, talk, read)).plan.decisions, [to] = (await plan({ start: 1.5, end: 2.15 }, talk, read)).plan.decisions;
      expect(from!.start).toBeGreaterThan(said.end);
      expect(from!.start).toBeLessThan(3.4);
      expect(to!.end).toBeGreaterThan(2.26);
      expect(to!.end).toBeLessThan(said.start);
    }
  });

  it("says so when an edge of a typed cut couldn't be measured", async () => {
    // Someone talks at both edges on the only recording there, and it has no transcript. The cut stays as typed.
    const { tl, sources } = fixture();
    sources.pages = () => [{ ...page, edges: joinEvidence([], { from: 0, to: 5, peaks: levels, rms: levels, speechActivity: voice }) }];
    const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.1, end: 3.44 })] }, sources));
    expect(plan.decisions).toMatchObject([{ start: 2.1, end: 3.44, review: false }]);
    expect(line).toMatchObject({ outcome: "cut", range: [2.1, 3.44],
      evidence: expect.stringContaining("The scan lacks the voice activity or word timings to place this edge. Saved as you placed it.") });
    expect(line).not.toHaveProperty("from");
  });

  it("finds nothing to trim in a pause that already plays as short as asked at the clip's speed", async () => {
    const { tl, sources } = fixture();
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { speed: 2 })];
    const plan = (c: Partial<DialogueCutInput>) => planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", ...c })] }, sources);
    // 1.2 s in the recording plays 0.6 s at 2x; 0.42 s plays 0.21 s.
    await expect(plan({ afterWord: 1, leave: .8 })).rejects.toThrow("plays 0.60 s, which leaves nothing to trim down to 0.80 s");
    await expect(plan({ afterWord: 0, leave: .3 })).rejects.toThrow("plays 0.21 s, which leaves nothing to trim down to 0.30 s");
    // 0.06 s of the recording comes out, which plays 0.03 s: too little to trim.
    await expect(plan({ afterWord: 1, leave: .57 })).rejects.toThrow("plays 0.60 s, which leaves nothing to trim down to 0.57 s");
  });

  it("refuses a pause reference that has nothing to trim, names no pause, or belongs to another kind", async () => {
    const { tl, sources } = fixture();
    const plan = (c: Partial<DialogueCutInput>) => planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", ...c })] }, sources);
    // “finish” to “first” plays 0.42 s.
    await expect(plan({ mediaId: "mic", afterWord: 0, leave: .5 })).rejects.toThrow("plays 0.42 s, which leaves nothing to trim down to 0.50 s");
    await expect(plan({ mediaId: "mic", afterWord: 2, leave: .25 })).rejects.toThrow("No word follows #2");
    // How long a pause plays is the agent's call: a pause reference without a length is sent back for one.
    await expect(plan({ mediaId: "mic", afterWord: 1 })).rejects.toThrow("give leave with afterWord");
    await expect(plan({ mediaId: "mic", afterWord: 1, leave: .25, kind: "retake" })).rejects.toThrow("afterWord names a pause");
    await expect(plan({ mediaId: "mic", afterWord: 1, fromWord: 1, toWord: 1 })).rejects.toThrow("without fromWord or toWord");
    // After an earlier cut the two words play in different clips: the pause is that join's.
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 2.5, 0), makeMediaClip("mic", 3, 5, 2.5)];
    await expect(plan({ mediaId: "mic", afterWord: 1, leave: .25 })).rejects.toThrow("does not play “first” and “next” (#1, #2) one after the other");
  });

  it("trims a pause across a split that takes nothing out as if the clip were whole", async () => {
    // A framing change splits the mic's clip inside the pause between “first” and “next”. The pieces play the recording
    // straight on, so keptPauses gives that pause its afterWord.
    const plan = async (...takes: Take[]) => {
      const { tl, sources } = laidOut(takes);
      return (await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .25 })] }, sources))).plan.decisions;
    };
    const whole = await plan(take(0, 5, 0));
    expect(await plan(take(0, 2.8, 0), take(2.8, 5, 2.8))).toEqual(whole);
    expect(await plan(take(0, 2.5, 0), take(2.5, 3, 2.5), take(3, 5, 3))).toEqual(whole);
    // The sound passes from the video's clip to the same recording on an audio track, in time with it.
    expect(await plan(take(0, 2.8, 0, 1, 0), take(2.5, 5, 2.5))).toEqual(whole);
    // From the split on at another speed, the pause isn't one stretch of the recording.
    await expect(plan(take(0, 2.8, 0), take(2.8, 5, 2.8, 2))).rejects.toThrow("does not play “first” and “next” (#1, #2) one after the other");
  });

  it("sets a pause that plays more than once aside with each time it plays, and saves the rest of the batch", async () => {
    // An opening copied from the talk plays its pause again later. The word before it can't say which one is meant, and
    // the first was trimmed whichever it was.
    const pause = cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .25 });
    const plan = (takes: Take[], ...others: DialogueCutInput[]) => {
      const { tl, sources } = laidOut(takes);
      return planDialogueBatch({ tl, localPauses: false, cuts: [pause, ...others] }, sources);
    };
    const { plan: rest, setAside } = await plan([take(0, 5, 0), take(0, 5, 5)], cut({ kind: "pause", start: 9, end: 9.5 }));
    expect(setAside).toMatchObject({ cuts: [0], disputedEdges: [{ cuts: [0] }] });
    expect(setAside!.disputedEdges[0]!.reason).toMatch(new RegExp("^cuts\\[0\\]: The pause between “first” and “next” \\(#1, #2\\) plays 2 times on version \\S+, at 2\\.200–3\\.400 s, 7\\.200–8\\.400 s\\. " +
      "A word index can't say which: give the range to remove as start/end in timeline seconds\\.$", "u"));
    expect(rest).toMatchObject({ outcome: "ready", decisions: [{ start: 9, end: 9.5, review: false }] });
    // A video clip's sound and the same sound on an audio track play it once.
    const once = await plan([take(0, 5, 0)]), synced = await plan([take(0, 5, 0), take(0, 5, 0, 1, 0)]);
    if (once.plan.outcome !== "ready" || synced.plan.outcome !== "ready") throw new Error("Not saved");
    expect(synced.plan.decisions).toEqual(once.plan.decisions);
  });

  it("sets a pause it can't trim aside with why, and saves the rest of the batch", async () => {
    // Levels in 10 ms steps: speech at .12, a breath at .02 (over the quiet bar, under speaking level), room at .001.
    const heard = (said: typeof words, level: (t: number) => number, talk: TimeRange[]) => {
      const { tl, sources } = fixture();
      const rms = Array.from({ length: 500 }, (_, i) => level((i + .5) / 100));
      sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: talk }) }];
      sources.words = async () => said;
      return { tl, sources };
    };
    const during = (talk: TimeRange[], t: number) => talk.some(v => v.start <= t && t < v.end);
    const pause = (c: Partial<DialogueCutInput>) => cut({ kind: "pause", mediaId: "mic", ...c });

    // The quiet between “finish” and “first” is 1.41–1.52 s. Clear of each word it holds one frame of a 30 fps
    // version, 1.467 s, so both edges of a trim to 0.07 s land on it.
    const tight = [{ start: 1, end: 1.4, text: "finish" }, { start: 1.53, end: 1.9, text: "first" }, { start: 3, end: 3.4, text: "next" }, { start: 3.9, end: 4.2, text: "last" }];
    const tightTalk = [{ start: .98, end: 1.41 }, { start: 1.52, end: 1.92 }, { start: 3, end: 3.42 }, { start: 3.9, end: 4.22 }];
    const one = heard(tight, t => during(tightTalk, t) ? .12 : .001, tightTalk);
    await expect(planDialogueCuts({ tl: one.tl, localPauses: false, cuts: [pause({ afterWord: 0, leave: .07 })] }, one.sources))
      .rejects.toThrow("would take out 50 ms: the quiet between the words holds no whole frame of version");
    // Beside another cut it is named and set aside, where the empty range it made once refused them both.
    const batch = [pause({ afterWord: 0, leave: .07 }), pause({ afterWord: 1, leave: .25 })];
    const named = await planDialogueCuts({ tl: one.tl, localPauses: false, cuts: batch }, one.sources);
    expect(named).toMatchObject({ outcome: "needsRevision", disputedEdges: [{ cuts: [0] }] });
    if (named.outcome === "needsRevision") expect(named.disputedEdges[0]!.reason).toMatch(/^cuts\[0\]: The pause between “finish” and “first” \(#0, #1\) plays 0\.13 s.*It plays as it is\. It was left out of this save; the other cuts are unaffected\.$/u);
    const rest = await planDialogueCuts({ tl: one.tl, localPauses: false, cuts: batch, setAside: new Set([0]) }, one.sources);
    expect(rest).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
    if (rest.outcome === "ready") expect(rest.removals.map(r => r.input)).toEqual([1]);

    // Half a second between “finish” and “first”: 0.09 s of quiet, then a breath that runs up to “first”. A trim stays
    // in the quiet, so it can't reach 0.1 s, and the refusal says that instead of “plays 0.50 s, which leaves nothing
    // to trim down to 0.10 s”.
    const breathy = [{ start: 1, end: 1.4, text: "finish" }, { start: 1.9, end: 2.3, text: "first" }, { start: 3, end: 3.4, text: "next" }];
    const breathTalk = [{ start: .98, end: 1.41 }, { start: 1.9, end: 2.32 }, { start: 3, end: 3.42 }];
    const two = heard(breathy, t => during(breathTalk, t) ? .12 : t >= 1.5 && t < 1.9 ? .02 : .001, breathTalk);
    const refused = planDialogueCuts({ tl: two.tl, localPauses: false, cuts: [pause({ afterWord: 0, leave: .1 })] }, two.sources);
    await expect(refused).rejects.toThrow("plays 0.50 s, but a trim stays inside the measured quiet beside the two words");
    await expect(refused).rejects.toThrow("give the range in timeline seconds: the wait is 1.40–1.90 s on version");
    await expect(refused).rejects.not.toThrow("leaves nothing to trim");
    // A pause that already plays as short as asked is set aside the same way beside another cut.
    const fits = await planDialogueCuts({ tl: two.tl, localPauses: false, cuts: [pause({ afterWord: 0, leave: .6 }), pause({ afterWord: 1, leave: .25 })] }, two.sources);
    expect(fits).toMatchObject({ outcome: "needsRevision", disputedEdges: [{ cuts: [0] }] });
    if (fits.outcome === "needsRevision") expect(fits.disputedEdges[0]!.reason).toContain("plays 0.50 s, which leaves nothing to trim down to 0.60 s");
  });

  describe("where a clip plays another audio track than its recording is read on", () => {
    // The mic's file has a guest's microphone on its second track. Its words and quiet are read from the first, so a guest who
    // talks all through the pause between “first” and “next” was quiet there, and a trim took the whole answer out.
    const unread = (track: AudioTrackSelection, mediaId = "mic") =>
      `This version plays audioTrack ${JSON.stringify(track)} of ${mediaId} here, and its words and quiet are read from audioTrack 0`;
    const pause = cut({ kind: "pause", mediaId: "mic", afterWord: 1, leave: .25 });
    /** Clips of mic, those with a `plays` on that track of it. */
    async function recorder(takes: Array<Take & { plays?: AudioTrackSelection }>) {
      const f = laidOut(takes), { media } = await f.sources.project();
      media[0]!.audioStreams = [{ index: 0 }, { index: 1 }];
      for (const { clip, plays } of takes) if (plays !== undefined) clip.audioTrack = plays;
      return f;
    }

    it.each<AudioTrackSelection>([1, "all"])("sets a cut or a pause named by its words aside on %j, says how to have it read, and saves the rest", async plays => {
      const { tl, sources } = await recorder([{ ...take(0, 5, 0), plays }]), typed = cut({ kind: "pause", start: 4.2, end: 4.6 });
      for (const named of [pause, cut(refs.word), cut(refs.range)]) {
        const { plan, setAside } = await planDialogueBatch({ tl, localPauses: false, cuts: [named, typed] }, sources);
        expect(setAside).toMatchObject({ cuts: [0], disputedEdges: [{ cuts: [0] }] });
        expect(setAside!.disputedEdges[0]!.reason).toContain(unread(plays));
        expect(setAside!.disputedEdges[0]!.reason).toContain("media_manage set_audio_track");
        expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: 4.2, end: 4.6, review: false }] });
      }
      // A keep takes nothing out, and is still what the other cuts must not reach.
      const keep = cut({ ...refs.word, decision: "keep" }), usual = await recorder([take(0, 5, 0)]);
      expect(await planDialogueCuts({ tl, localPauses: false, cuts: [keep] }, sources))
        .toEqual(await planDialogueCuts({ tl: usual.tl, localPauses: false, cuts: [keep] }, usual.sources));
    });

    it("leaves a range given in seconds as typed there, and says nothing was read", async () => {
      for (const plays of [1, "all"] as const) for (const asked of [{ start: 2.5, end: 3.2 }, { start: 1.6, end: 3.1, leave: .3 }]) {
        const { tl, sources } = await recorder([{ ...take(0, 5, 0), plays }]);
        const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut(asked)] }, sources));
        expect(plan.decisions).toMatchObject([{ start: asked.start, end: asked.end, review: false }]);
        expect(line).toMatchObject({ outcome: "cut", evidence: expect.stringContaining(unread(plays)) });
        expect(line!.evidence).toContain("Saved as you placed it.");
      }
    });

    it("holds a range typed into a word of the track that was read where every track plays, and applies it where that track doesn't play", async () => {
      // 1.9 s is inside “first”, which sounds there whatever the guest does. 3.43 s is just inside “next”.
      const save = async (f: ReturnType<typeof fixture>, asked: TimeRange) => whenSaved(planDialogueCuts({ tl: f.tl, localPauses: false, cuts: [cut(asked)] }, f.sources));
      const asked = { start: 1.9, end: 3.1 }, all = await recorder([{ ...take(0, 5, 0), plays: "all" }]);
      const { plan, line } = await save(all, asked);
      expect(plan.decisions).toMatchObject([{ end: 3.1, review: true }]);
      expect(plan.decisions[0]!.start).toBeGreaterThan(2.2);
      expect(line!.evidence).toContain("to preserve “first”");
      expect(line!.evidence).toContain(unread("all"));
      expect((await save(await recorder([{ ...take(0, 5, 0), plays: 1 }]), asked)).plan.decisions).toMatchObject([{ ...asked, review: false }]);
      // Just before “first” it applies as typed, and says how soon the word it takes out sounds, for the picture.
      expect((await save(all, { start: 1.77, end: 3.1 })).line!.evidence).toContain("the removed sound starts 0.03 s after the cut");
      // Moved out of a word, the start doesn't take the pause before it along: the guest can be talking there.
      const both = await recorder([{ ...take(0, 5, 0, 1, 0), plays: 1 }, take(0, 5, 0)]);
      for (const f of [all, both]) expect((await save(f, { start: 3.43, end: 4.5 })).plan.decisions[0]!.start).toBeGreaterThan(3.3);
    });

    it("places a cut by the clip whose track was read, and says of a pause that the other beside it wasn't", async () => {
      const save = async ({ tl, sources }: ReturnType<typeof fixture>, asked: DialogueCutInput) => {
        const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [asked] }, sources));
        return { decisions: plan.decisions, evidence: line?.evidence };
      };
      // The host and the guest from the same file, each on its own clip, the guest's first. Then a guest from a file of their own.
      const both = await recorder([{ ...take(0, 5, 0, 1, 0), plays: 1 }, take(0, 5, 0)]), guest = await withSecond(() => .001, []);
      (await guest.sources.project()).media[1]!.audioStreams = [{ index: 0 }, { index: 1 }];
      (guest.tl.tracks[0]!.clips[0] as MediaClip).audioTrack = 1;
      for (const [f, id] of [[both, "mic"], [guest, "second"]] as const) {
        for (const asked of [pause, cut(refs.word)]) expect((await save(f, asked)).decisions).toEqual((await save(fixture(), asked)).decisions);
        expect((await save(fixture(), pause)).evidence).toBeUndefined();
        expect((await save(f, pause)).evidence).toEqual(expect.stringContaining(unread(1, id)));
      }
      // From a split in the pause on, the mic's clip plays the guest: the trim would go on into what nobody read.
      const split = await recorder([take(0, 2.8, 0), { ...take(2.8, 5, 2.8), plays: 1 }]);
      await expect(planDialogueCuts({ tl: split.tl, localPauses: false, cuts: [pause] }, split.sources)).resolves
        .toMatchObject({ outcome: "needsRevision", disputedEdges: [{ cuts: [0], reason: expect.stringContaining(unread(1)) }] });
    });
  });

  it("tells the agent when a held word range has a saying of the same words with quiet at both edges", async () => {
    // “go a, b a, b end”, with a pause only after each “a”. Taking the first “a b” leaves no quiet before it; taking
    // “b a” leaves the same “go a b end” to play and has the pauses at both its edges.
    const said = [{ start: 1, end: 1.3, text: "go" }, { start: 1.3, end: 1.6, text: "a" }, { start: 2, end: 2.3, text: "b" },
      { start: 2.3, end: 2.6, text: "a" }, { start: 3, end: 3.3, text: "b" }, { start: 3.3, end: 3.6, text: "end" }];
    const talk = [{ start: .98, end: 1.62 }, { start: 2, end: 2.62 }, { start: 3, end: 3.62 }];
    const rms = Array.from({ length: 250 }, (_, i) => talk.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const scan: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const { tl, sources } = fixture();
    const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 2 })] },
      { ...sources, pages: () => [scan], words: async () => said });
    if (planned.outcome !== "ready") throw new Error(planned.outcome);
    expect(planned.decisions[0]!.review).toBe(true);
    // The agent reads which range to use; the editor's reason names no word indices.
    expect(dialogueGate(planned).decisions[0]!.evidence).toContain("Words #2–#3 leave the same words playing and have measured quiet at both edges.");
    expect(planned.decisions[0]!.reason).not.toContain("#2");
  });

  it("reads the removed sound before a cut's end in the clip that ends there, not the recording before the next clip", async () => {
    // Two clips of the take: 0–3 s, then 4–5 s from 3 s. Sound at 3.95–4.0 s of the recording plays in neither.
    const said = [{ start: 1, end: 1.4, text: "finish" }, { start: 4.1, end: 4.5, text: "next" }];
    const rms = Array.from({ length: 250 }, (_, i) => (i >= 50 && i < 70) || (i >= 197 && i < 200) || (i >= 205 && i < 225) ? .12 : .001);
    const scan: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms,
      speechActivity: [{ start: 1, end: 1.4 }, { start: 3.94, end: 4 }, { start: 4.1, end: 4.5 }] }) };
    const { tl, sources } = fixture();
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 3, 0), makeMediaClip("mic", 4, 5, 3)];
    const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2, end: 3, kind: "coaching" })] },
      { ...sources, pages: () => [scan], words: async () => said });
    if (planned.outcome !== "ready") throw new Error(planned.outcome);
    expect(planned.decisions[0]).toMatchObject({ start: 2, end: 3, review: false });
    expect(dialogueGate(planned).decisions.map(d => d.evidence).join(" ")).not.toContain("the removed sound");
  });

  it("cuts a doubled word that follows the word before it without a pause, at the dip between the two", async () => {
    // “recognized that”, a pause, “that likely”: the first “that” runs straight on from “recognized”.
    const said = [{ start: 1, end: 1.4, text: "recognized" }, { start: 1.4, end: 1.7, text: "that" }, { start: 2.5, end: 2.8, text: "that" }, { start: 2.8, end: 3.2, text: "likely" }];
    const talk = [{ start: .98, end: 1.72 }, { start: 2.5, end: 3.22 }];
    const plan = async (between: number) => {
      // 20 ms between the two words at `between`; everything else in the voice is at speaking level.
      const rms = Array.from({ length: 250 }, (_, i) => i === 70 ? between : talk.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
      const scan: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
      const { tl, sources } = fixture();
      const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1, decision })] },
        { ...sources, pages: () => [scan], words: async () => said });
      if (planned.outcome !== "ready") return { planned };
      return { planned, decision: planned.decisions[0]!, gate: dialogueGate(planned, []).decisions[0]! };
    };
    const decision = "cut" as const;
    // A level of .001 is -60 dBFS, room tone: the cut applies from that instant to the quiet before the repeat.
    const dipped = await plan(.001);
    expect(dipped.decision).toMatchObject({ review: false, start: 1.4, end: 2.467 });
    // A trough at -45 dBFS, well under the words either side, is the low point an editor cuts on as well (2026-11-16).
    expect((await plan(.0056)).decision).toMatchObject({ review: false, start: 1.4 });
    expect(dipped.gate).toMatchObject({ outcome: "cut", evidence: expect.stringContaining("No pause between “recognized” and “that”: the start is at the lowest level between them (-60 dBFS).") });
    // The repeat starts right after the cut. The cut applies and the gate tells the agent; whether the editor needs
    // to watch the join is the agent's call, so Scarlet flags nothing itself.
    expect(dipped.decision.check).toBeUndefined();
    expect(dipped.gate.evidence).toContain("the removed sound starts 0.02 s after the cut");
    // Spoken straight through, or with a dip no deeper than a sibilant's hiss, the words part where the transcript parts
    // them: where an editor cuts running speech (2026-11-18). The cut applies there, and the gate says so.
    for (const level of [.12, .008]) {
      const through = await plan(level);
      expect(through.decision).toMatchObject({ review: false, start: 1.4 });
      expect(through.decision!.held).toBeUndefined();
      expect(through.gate!.evidence).toContain("No pause or low point between “recognized” and “that”: they run together, and the start is where the transcript parts them.");
    }
  });

  it("says how near the removed sound comes to a cut in timeline seconds on a clip at double speed", async () => {
    // As above: “recognized that”, a pause, “that likely”, with the first “that” run straight on from “recognized”.
    const said = [{ start: 1, end: 1.4, text: "recognized" }, { start: 1.4, end: 1.7, text: "that" }, { start: 2.5, end: 2.8, text: "that" }, { start: 2.8, end: 3.2, text: "likely" }];
    const talk = [{ start: .98, end: 1.72 }, { start: 2.5, end: 3.22 }];
    const rms = Array.from({ length: 250 }, (_, i) => i === 70 ? .001 : talk.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const scan: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const { tl, sources } = fixture();
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0, { speed: 2 })];
    const planned = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1 })] },
      { ...sources, pages: () => [scan], words: async () => said });
    expect(planned.outcome).toBe("ready");
    if (planned.outcome !== "ready") return;
    // 0.02 s of the recording after the cut plays in 0.01 s.
    expect(dialogueGate(planned, []).decisions[0]!.evidence).toContain("the removed sound starts 0.01 s after the cut");
  });

  it("names a word too short to remove from running speech, so the rest of its batch can be planned without it", async () => {
    // “click it it kind”, said straight through: the recording has no sound of its own for the second “it”. Then a pause and “first”.
    const said = [{ start: 1, end: 1.22, text: "click" }, { start: 1.22, end: 1.32, text: "it" }, { start: 1.32, end: 1.32, text: "it" },
      { start: 1.32, end: 1.6, text: "kind" }, { start: 2.4, end: 2.8, text: "first" }, { start: 4, end: 4.4, text: "next" }];
    const talk = [{ start: .98, end: 1.62 }, { start: 2.4, end: 2.82 }, { start: 4, end: 4.42 }];
    const rms = Array.from({ length: 250 }, (_, i) => talk.some(v => v.start <= i/50 && i/50 < v.end) ? .12 : .001);
    const scan: JoinPage = { mediaId: "mic", start: 0, end: 5, edges: joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: talk }) };
    const { tl, sources } = fixture();
    const live = { ...sources, pages: () => [scan], words: async () => said };
    const cuts = [cut({ mediaId: "mic", fromWord: 2, toWord: 2 }), cut({ mediaId: "mic", fromWord: 4, toWord: 4 })];
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts }, live);
    expect(plan).toMatchObject({ outcome: "needsRevision", disputedEdges: [{ cuts: [0], reason: expect.stringContaining("cuts[0]: Words #2–#2 (“it”) leave no range to remove") }] });
    const rest = await planDialogueCuts({ tl, localPauses: false, cuts, setAside: new Set([0]) }, live);
    expect(rest).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
    if (rest.outcome === "ready") expect(dialogueGate(rest).decisions).toEqual([expect.objectContaining({ cut: 1, words: "first" })]);
  });

  it("saves only the submitted cut when another quiet gap falls inside its range", async () => {
    const { tl, sources } = fixture();
    sources.sound = async () => ({ seconds: 0, runs: [] });
    const decided = cut({ kind: "pause", start: 4.2, end: 4.6 });
    const plan = await planDialogueCuts({ tl, localPauses: false, range: { start: 0, end: 5 }, cuts: [decided] }, sources);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ kind: "pause", start: 4.2, end: 4.6 }] });
  });

  it("places a word reference in the measured silence beside the removed words", async () => {
    const { tl, sources } = fixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1 })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [d] = plan.decisions;
    expect(d!.start).toBeGreaterThanOrEqual(1.44);
    expect(d!.end).toBeLessThanOrEqual(3.4);
    expect(d!.review).toBe(false);
    expect(dialogueGate(plan).decisions).toEqual([expect.objectContaining({ cut: 0, words: "first", outcome: "cut" })]);
  });

  it("measures at the kept words too when a pause is longer than the reading at its middle, and places the word reference beside them", async () => {
    const { tl, sources, measured } = fixture();
    const asked = () => measured.splice(0).map(m => Math.round(m.t * 100) / 100);
    const refer = async (fromWord: number, toWord: number) => {
      const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord, toWord })] }, sources);
      if (plan.outcome !== "ready") throw new Error(plan.outcome);
      return plan.decisions[0]!;
    };
    // An ordinary gap is measured as before: at the middle of the gap either side of “first”, then at the cut's own edges.
    expect(await refer(1, 1)).toMatchObject({ start: 1.5, end: 3.333, review: false });
    expect(asked()).toEqual([1.59, 2.8, 1.5, 3.33]);
    // Eight seconds of silence either side of “two three” and no scan. As in the live tool, each instant asked about is
    // read with the five seconds around it.
    const spoken = [{ start: 1, end: 1.4, text: "one" }, { start: 9.4, end: 9.8, text: "two" }, { start: 10.2, end: 10.6, text: "three" }, { start: 18.6, end: 19, text: "four" }];
    const pages: JoinPage[] = [];
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 21, 0)];
    sources.words = async () => spoken;
    sources.pages = () => pages;
    sources.measure = async points => {
      measured.push(...points);
      for (const { t } of points) {
        const from = Math.max(0, Math.floor(t) - 2), to = Math.min(21, Math.floor(t) + 3);
        const level = Array.from({ length: (to - from) * 50 }, (_, i) => spoken.some(w => w.start <= from + (i + .5) / 50 && from + (i + .5) / 50 < w.end) ? .12 : .001);
        pages.push({ mediaId: "mic", start: from, end: to, edges: joinEvidence(spoken, { from, to, peaks: level, rms: level, speechActivity: spoken.map(({ start, end }) => ({ start, end })) }) });
      }
    };
    // Neither middle reading reaches the kept word, so each kept word's edge is read as well. The cut then leaves the
    // air beside “one” and “four”, not the 1.75 s and 1.7 s of silence the middle readings stop short of.
    const take = await refer(1, 2);
    expect(asked()).toEqual([5.4, 14.6, 1.4, 18.6, 1.47, 18.53]);
    expect(take).toMatchObject({ start: 1.467, end: 18.533, review: false });
  });

  it("takes a removal to the clip's own edge where the word beside it doesn't play", async () => {
    // “finish” is said as the recording starts, and “next” was taken out by an earlier cut.
    for (const leave of [undefined, .6]) {
      const { tl, sources } = laidOut([take(1.38, 3.2, 0)]);
      const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1, leave })] }, sources);
      expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: 0, end: expect.closeTo(3.2 - 1.38, 6) }] });
    }
    // Where they play, the pause beside each stays, as the pace asks.
    const { tl, sources } = laidOut([take(1, 5, 0)]);
    const kept = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1 })] }, sources);
    expect(kept).toMatchObject({ outcome: "ready", decisions: [{ start: expect.closeTo(.53, 1), end: expect.closeTo(2.3, 1) }] });
  });

  it("keeps what a clip plays beside a removal, where the transcript stretched the next word over it", async () => {
    /** The planned range of a cut of one word, with sound where `heard` has it. */
    const without = async (said: Array<[start: number, end: number, text: string]>, heard: Array<[number, number]>, clips: Take[], word: number) => {
      const { tl, sources } = laidOut(clips);
      const stored = said.map(([start, end, text]) => ({ start, end, text })), sounds = heard.map(([start, end]) => ({ start, end }));
      const level = Array.from({ length: 500 }, (_, i) => sounds.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
      sources.words = async () => stored;
      sources.pages = () => [{ mediaId: "mic", start: 0, end: 10, edges: joinEvidence(stored, { from: 0, to: 10, peaks: level, rms: level, speechActivity: sounds }) }];
      const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: word, toWord: word })] }, sources);
      if (plan.outcome !== "ready") throw new Error(plan.outcome);
      return plan.decisions[0]!;
    };
    // “The company” was started over, and its first take is cut: the clip starts at 3.9 s, before “The company said, um”.
    // The transcript has the opening once, on the first take, with “said,” drawn out over the second.
    const again: Parameters<typeof without>[0] = [[.5, .9, "The"], [1, 1.4, "company"], [1.5, 5.3, "said,"], [5.5, 5.8, "um,"], [6.1, 6.4, "the"], [6.45, 6.8, "new"], [6.85, 7.3, "model"]];
    const heard: Array<[number, number]> = [[.5, .92], [1, 1.42], [4, 4.35], [4.4, 4.85], [4.95, 5.35], [5.5, 5.85], [6.1, 6.42], [6.45, 6.82], [6.85, 7.32]];
    const um = await without(again, heard, [take(3.9, 10, 0)], 3);
    expect(um.start).toBeGreaterThanOrEqual(5.35 - 3.9 - .01);
    expect(um.end).toBeLessThanOrEqual(6.1 - 3.9 + .01);
    // The last word, drawn out past the end of its clip.
    const last = await without([[5, 5.4, "and"], [5.5, 5.8, "um,"], [6, 9, "ship."]], [[5, 5.42], [5.5, 5.82], [6, 6.5]], [take(4.8, 7, 0)], 1);
    expect(last.end).toBeLessThanOrEqual(6 - 4.8 + .01);
    // A flash is told by how long it plays: at twice the speed, 0.19 s of “plan,” after a join is a scrap of a removed word, and goes.
    const plan: Parameters<typeof without>[0] = [[1, 1.4, "the"], [4.8, 5.25, "plan,"], [5.4, 5.8, "um,"], [6.2, 6.6, "we"], [6.7, 7.1, "ship"]];
    const scrap = await without(plan, plan.map(([start, end]) => [start, end]), [take(0, 3, 0, 2), take(5.06, 10, 1.5, 2)], 2);
    expect(scrap.start).toBe(1.5);
  });

  it("meets the start and the end of the video that a cut stops a few frames short of", async () => {
    const { tl, sources } = laidOut([take(0, 5, 0)]);
    const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: .05, end: 1.6 })] }, sources));
    expect(plan.decisions[0]).toMatchObject({ start: 0 });
    expect(line!.evidence).toContain("The start met the start of the video: the 50 ms between would have played as a flash.");
    const last = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 3, end: 4.95 })] }, sources));
    expect(last.plan.decisions[0]).toMatchObject({ end: 5 });
    expect(last.line!.evidence).toContain("The end met the end of the video: the 50 ms between would have played as a flash.");
  });

  it("leaves a word said in those few frames at the start or the end, however long the transcript makes it", async () => {
    const { tl, sources } = laidOut([take(0, 5, 0)]);
    // An aligner gives an “I” as little as 40 ms.
    for (const [i, so] of [[[.01, .08], [4.93, 4.99]], [[0, .04], [4.96, 5]]] as const) {
      sources.words = async () => [{ start: i[0], end: i[1], text: "I" }, ...words, { start: so[0], end: so[1], text: "so" }];
      const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: .09, end: 1.6 }), cut({ kind: "pause", start: 4, end: 4.92 })] }, sources);
      expect(plan).toMatchObject({ outcome: "ready", decisions: [{ start: .09 }, { end: 4.92 }] });
    }
    // Or draws one out past where the cut of the word after it begins: “I” is heard for 60 ms of its 300, and “um,” is cut.
    const drawn = [{ start: 0, end: .3, text: "I" }, { start: .3, end: .7, text: "um," }, ...words], sounds = [{ start: 0, end: .06 }, { start: .3, end: .7 }, ...voice];
    const level = Array.from({ length: 250 }, (_, i) => sounds.some(v => v.start <= i / 50 && i / 50 < v.end) ? .12 : .001);
    sources.words = async () => drawn;
    sources.pages = () => [{ mediaId: "mic", start: 0, end: 5, edges: joinEvidence(drawn, { from: 0, to: 5, peaks: level, rms: level, speechActivity: sounds }) }];
    const um = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1 })] }, sources));
    expect(um.plan.decisions[0]!.start).toBeGreaterThanOrEqual(.06);
    expect(um.plan.decisions[0]!.start).toBeLessThanOrEqual(cutSliverLimit(30));
    // The first of a word that is cut is no word to keep.
    sources.pages = () => [page];
    sources.words = async () => [{ start: .02, end: .6, text: "um," }, ...words];
    expect(await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: .09, end: .9 })] }, sources)).toMatchObject({ outcome: "ready", decisions: [{ start: 0 }] });
  });

  it("leaves a short word where the camera starts under a card on another track", async () => {
    const { tl, sources } = laidOut([take(0, 5, 2)]), project = await sources.project();
    project.media.push({ id: "card", kind: "graphic", name: "Card", path: "card.mov", hasAudio: false });
    sources.project = async () => project;
    tl.tracks[0]!.clips = [makeMediaClip("card", 0, 2, 0)];
    sources.words = async () => [{ start: .01, end: .08, text: "I" }, ...words];
    expect(await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.1, end: 3.6 })] }, sources)).toMatchObject({ outcome: "ready", decisions: [{ start: 2.1 }] });
  });

  it("says nothing of an edge that only rounding kept from the end of the video", async () => {
    const { tl, sources } = laidOut([take(0, 5, 0)]);
    const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 3, end: 4.9997 })] }, sources));
    expect(plan.decisions[0]).toMatchObject({ end: 5 });
    expect(line?.evidence ?? "").not.toContain("flash");
  });

  it("says how much picture without sound a removal of the first or last words leaves past them", async () => {
    /** A cut of one word with the microphone on `mic`, and `picture` on the video track. */
    const without = async (word: number, mic: [from: number, to: number, at: number], picture: Array<[id: string, from: number, to: number, at: number]>) => {
      const { tl, sources } = laidOut([take(...mic)]), project = await sources.project();
      project.media.push({ id: "cam", kind: "video", name: "Camera", path: "cam.mp4", hasAudio: false });
      sources.project = async () => project;
      tl.tracks[0]!.clips = picture.map(([id, from, to, at]) => makeMediaClip(id, from, to, at));
      const { plan, line } = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: word, toWord: word })] }, sources));
      return { ...plan.decisions[0]!, told: line?.evidence ?? "" };
    };
    // The camera was stopped 0.3 s after the microphone, or started 0.3 s before it.
    expect(await without(2, [0, 5, 0], [["cam", 0, 5.3, 0]])).toMatchObject({ end: 5, review: false, told: "0.30 s of picture without sound plays on after this, to the end of the video. To take it too, give the cut in seconds." });
    expect(await without(0, [.5, 5, .3], [["cam", 0, 4.8, 0]])).toMatchObject({ start: .3, review: false, told: "0.30 s of picture without sound plays before this, from the start of the video. To take it too, give the cut in seconds." });
    // Nothing where the two end together, nor where the picture is meant to go on.
    for (const picture of [[["cam", 0, 5, 0]], [["cam", 0, 7, 0]]] as Parameters<typeof without>[2][]) expect(await without(2, [0, 5, 0], picture)).toMatchObject({ end: 5, told: "" });
    // A few frames of it go with the cut, and only that is said.
    const few = await without(2, [0, 5, 0], [["cam", 0, 5.1, 0]]);
    expect(few).toMatchObject({ end: 5.1, told: expect.stringContaining("The end met the end of the video") });
    expect(few.told).not.toContain("To take it too");
  });

  it("keeps a removal of the edit's last words inside an edit that ends between two milliseconds", async () => {
    const { tl, sources } = fixture();
    // The clip ends on a frame of a 30 fps edit, 4.9666… s. Rounded to the millisecond, the word range would end past it.
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 149 / 30, 0)];
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord: 2, toWord: 2, decision: "review" })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(plan.decisions[0]!.end).toBe(149 / 30);
  });

  it("narrows a pause whose edge is on a word onto the quiet, keeps it a cut and reports the change", async () => {
    const { tl, sources } = fixture();
    // Placed from word timings: it ends a twentieth of a second into "next", whose sound starts at 3.4 s.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.5, end: 3.45, kind: "pause" })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [pause] = plan.decisions;
    expect(pause).toMatchObject({ start: 2.5, review: false, kind: "pause", originalRange: undefined });
    expect(pause!.end).toBeLessThan(3.4);
    expect(pause!.end).toBeGreaterThan(3);
    expect(dialogueGate(plan).decisions).toEqual([expect.objectContaining({ cut: 0, kind: "pause", asked: "cut", outcome: "cut",
      from: [2.5, 3.45], evidence: expect.stringMatching(/end moved 0\.\d+ s earlier into the pause to preserve “next”/) })]);
    // A pause that starts in the tail of the word before it is narrowed the other way, and one in the quiet is left alone.
    const tail = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.22, end: 3.2, kind: "pause" })] }, sources);
    if (tail.outcome !== "ready") throw new Error(tail.outcome);
    expect(tail.decisions[0]).toMatchObject({ end: 3.2, review: false });
    expect(tail.decisions[0]!.start).toBeGreaterThan(2.26);
    const quiet = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.5, end: 3.2, kind: "pause" })] }, sources);
    if (quiet.outcome !== "ready") throw new Error(quiet.outcome);
    expect(quiet.decisions[0]).toMatchObject({ start: 2.5, end: 3.2, review: false });
    expect(dialogueGate(quiet, []).unchangedCuts).toBe(1);
  });

  it("leaves a pause's edge where it meets the removal beside it, so no few frames of picture stay between them", async () => {
    const { tl, sources } = fixture();
    // The same pause, now ending where a stretch of production talk starts.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.22, end: 3.45, kind: "pause" }), cut({ start: 3.45, end: 4.4, kind: "coaching" })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [pause, talk] = plan.decisions;
    expect(pause!.end).toBe(3.45);
    expect(talk!.start).toBe(3.45);
    // Its other edge, in the tail of "first", still moves onto the quiet.
    expect(pause!.start).toBeGreaterThan(2.26);
    // Beside a range the agent keeps, the edge moves as before.
    const kept = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 3.45, kind: "pause" }), cut({ start: 3.45, end: 4.4, kind: "coaching", decision: "keep" })] }, sources);
    if (kept.outcome !== "ready") throw new Error(kept.outcome);
    expect(kept.decisions[0]!.end).toBeLessThan(3.4);
  });

  it("preserves a wordless moment between two removals and between a selected removal and an earlier join", async () => {
    const { tl, sources } = fixture();
    // A pause cut stops five frames short of the production talk after it; nothing is said in between.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 2.5, end: 3.0, kind: "pause" }), cut({ start: 3.1667, end: 4.4, kind: "coaching" })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(plan.decisions.map(d => [d.start, d.end])).toEqual([[2.5, 3], [3.1667, 4.4]]);
    // Nothing moved: the gate only says what the coaching cut takes out and plays.
    expect(dialogueGate(plan).decisions).toEqual([{ cut: 1, kind: "coaching", asked: "cut", outcome: "cut", range: [3.17, 4.4], removes: "next",
      plays: "… finish first ‖" }]);
    // With a word in between, both stay where they were asked.
    const spoken = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 1.5, end: 1.7, kind: "pause" }), cut({ start: 2.3, end: 3.2, kind: "pause" })] }, sources);
    if (spoken.outcome !== "ready") throw new Error(spoken.outcome);
    expect(spoken.decisions.map(d => [d.start, d.end])).toEqual([[1.5, 1.7], [2.3, 3.2]]);
    // So does a piece the agent chose to keep.
    const kept = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 2.5, end: 2.8, kind: "pause" }),
      cut({ start: 2.8, end: 3.0, kind: "pause", decision: "keep" }), cut({ start: 3.0, end: 3.2, kind: "pause" })] }, sources);
    if (kept.outcome !== "ready") throw new Error(kept.outcome);
    expect(kept.decisions.map(d => [d.start, d.end])).toEqual([[2.5, 2.8], [3.0, 3.2]]);
    // An earlier part cut 2.4-2.6 s out. This part's pause starts four frames after that join.
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 2.4, 0), makeMediaClip("mic", 2.6, 5, 2.4)];
    const later = await planDialogueCuts({ tl, localPauses: false, anchor: { time: 2.5, end: 3.2 }, cuts: [cut({ start: 2.5333, end: 3.0, kind: "pause" })] }, sources);
    if (later.outcome !== "ready") throw new Error(later.outcome);
    expect(later.decisions.map(d => [d.start, d.end])).toEqual([[2.5333, 3]]);
    expect(dialogueGate(later, []).decisions).toEqual([]);
  });

  it.each(["filler", "retake"] as const)("says that a %s named by its words takes out a clip set between two of them too, of another recording or its own", async kind => {
    // “finish” plays, then a guest's answer, then “first”: two words of the mic that follow each other in its own count.
    const said = [{ start: .3, end: .6, text: "we" }, { start: .7, end: 1.1, text: "baked" }, { start: 1.2, end: 1.7, text: "bread." }];
    const { tl, sources } = await withSecond(t => said.some(w => w.start <= t && t < w.end) ? .12 : .001, said, said);
    sources.words = async id => id === "second" ? said : words;
    const saved = () => whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind, mediaId: "mic", fromWord: 0, toWord: 1 })] }, sources));
    tl.tracks[0]!.clips = [makeMediaClip("second", 0, 2, 1.6)];
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 1.6, 0), makeMediaClip("mic", 1.6, 5, 3.6)];
    const { plan, line } = await saved();
    expect(plan.decisions).toMatchObject([{ review: false }]);
    expect(line).toMatchObject({ words: "finish first", outcome: "cut", removes: "finish we baked bread. first" });
    expect(line!.evidence).toContain("Between these words the video plays 2.00 s of second (1.60–3.60 s), and the cut takes that out too.");
    // A passage from later in the mic's own recording, moved to the same place.
    tl.tracks[0]!.clips = [];
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 1.6, 0), makeMediaClip("mic", 3, 4.4, 1.6), makeMediaClip("mic", 1.6, 3, 3)];
    expect((await saved()).line).toMatchObject({ words: "finish first", removes: "finish next first",
      evidence: expect.stringContaining("Between these words the video plays 1.40 s of mic (1.60–3.00 s), and the cut takes that out too.") });
    // A second microphone running under the mic is under these words, not between them: “we baked” plays at 1.05–1.85 s.
    tl.tracks[0]!.clips = [makeMediaClip("second", 0, 1.15, .75)];
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 1.6, 0), makeMediaClip("mic", 1.6, 5, 1.6)];
    const beside = (await saved()).line;
    expect(beside).toMatchObject({ words: "finish first", outcome: "cut" });
    expect(beside).not.toHaveProperty("removes");
    expect(beside!.evidence ?? "").not.toContain("Between these words");
  });

  it("lets a word reference's placed edge give way to the range the agent decided beside it", async () => {
    const { tl, sources } = fixture();
    // A pause cut over the silence after "finish", then "first" by its index. Scarlet places the word cut's start in
    // that same silence, on the frame at 1.5 s, inside the pause cut. Both come out; the word cut starts where the pause ends.
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 1.5, end: 1.75, kind: "pause" }), { kind: "retake", decision: "cut", reason: "Earlier take.", mediaId: "mic", fromWord: 1, toWord: 1 }] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    const [pause, take] = plan.decisions;
    expect(pause!.end).toBe(1.75);
    expect(take!.start).toBe(1.75);
    expect(take!.end).toBeCloseTo(3.333, 2);
    // The agent is told where Scarlet had placed the edge and why it moved.
    expect(dialogueGate(plan).decisions).toContainEqual(expect.objectContaining({ cut: 1,
      evidence: expect.stringContaining("Scarlet placed its start at 1.5 s, inside cut 0; it moved to 1.75 s to meet that cut.") }));
    // The other way round: the pause after the word, given in seconds, starts inside the word cut's placed end.
    const after = await planDialogueCuts({ tl, localPauses: false, cuts: [
      { kind: "retake", decision: "cut", reason: "Earlier take.", mediaId: "mic", fromWord: 1, toWord: 1 }, cut({ start: 2.6, end: 3.35, kind: "pause" })] }, sources);
    if (after.outcome !== "ready") throw new Error(after.outcome);
    expect(after.decisions.map(d => d.kind)).toEqual(["retake", "pause"]);
    expect(after.decisions[0]!.end).toBe(2.6);
    expect(after.decisions[1]!.start).toBe(2.6);
    // A range that reaches into the words themselves is the agent's overlap, and is named.
    await expect(planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 1.5, end: 1.9, kind: "pause" }), { kind: "retake", decision: "cut", reason: "Earlier take.", mediaId: "mic", fromWord: 1, toWord: 1 }] }, sources))
      .rejects.toThrow(/cut 1 \(words placed at 1\.5–3\.33 s\) overlaps cut 0 \(1\.5–1\.9 s\)/);
  });

  it("cuts the silence between words to cut and words to keep, whichever is listed first", async () => {
    // Scarlet places both ranges in the silence between the takes. Listed first, the cut gave that silence to the take it
    // keeps, and the whole wait before it played on.
    const { tl, sources } = fixture();
    const named = (word: number, decision: "cut" | "keep") => cut({ mediaId: "mic", fromWord: word, toWord: word, decision });
    const removed = async (...cuts: DialogueCutInput[]) =>
      (await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts }, sources))).plan.decisions.map(({ start, end }) => ({ start, end }));
    // The transcript can time a word a little off its sound: here “first” ends 80 ms after it, or “next” starts 80 ms before.
    for (const read of [words, words.map(w => w.text === "first" ? { ...w, end: 2.34 } : w), words.map(w => w.text === "next" ? { ...w, start: 3.32 } : w)]) {
      sources.words = async () => read;
      sources.pages = () => [{ ...page, edges: joinEvidence(read, { from: 0, to: 5, peaks: levels, rms: levels, speechActivity: voice }) }];
      for (const [out, stays] of [[1, 2], [2, 1]] as const) {
        const alone = await removed(named(out, "cut"));
        expect(await removed(named(out, "cut"), named(stays, "keep"))).toEqual(alone);
        expect(await removed(named(stays, "keep"), named(out, "cut"))).toEqual(alone);
      }
      // “first” as the repeat check names it.
      const repeat = cut({ occurrence: { mediaId: "mic", clipId: tl.tracks[1]!.clips[0]!.id, words: [read[1]!], before: read[0], after: read[2] } });
      expect(await removed(repeat, named(2, "keep"))).toEqual(await removed(named(1, "cut")));
    }
  });

  it("still refuses a cut that reaches into words to keep in another clip", async () => {
    const plan = ({ tl, sources }: ReturnType<typeof fixture>, mediaId: string, word: number) => planDialogueCuts({ tl, localPauses: false,
      cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 1 }), cut({ mediaId, fromWord: word, toWord: word, decision: "keep" })] }, sources);
    // An earlier join faded over twelve frames: “next” sounds from 2.4 s, and the clip that plays “first” runs on to 2.55 s.
    await expect(plan(laidOut([take(0, 2.55, 0), take(3.15, 5, 2.15, 1, 0)]), "mic", 2)).rejects.toThrow("overlaps");
    // Someone speaks on a second mic over the word to cut.
    const sure = [{ start: 1.85, end: 2.2, text: "sure" }], second = await withSecond(t => t >= 1.85 && t < 2.2 ? .12 : .001, sure, sure);
    second.sources.words = async id => id === "second" ? sure : words;
    await expect(plan(second, "second", 0)).rejects.toThrow("overlaps");
  });

  it("takes a range to the edit's end, given to the millisecond, as ending there", async () => {
    const { tl, sources } = fixture();
    // The edit ends at 4.9666… s, which reads as 4.967.
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 149 / 30, 0)];
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 4.2, end: 4.967, kind: "pause" })] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(plan.decisions[0]).toMatchObject({ start: 4.2, end: 149 / 30 });
    // Further past the end is still refused.
    await expect(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 4.2, end: 4.98, kind: "pause" })] }, sources)).rejects.toThrow("fall outside the range");
  });

  it("takes a range to the ends of the marked stretch, given to the hundredth as the request says them, as the whole stretch", async () => {
    const { tl, sources } = fixture();
    // Frames 124 and 149 are said a little outside the stretch, as 4.13 and 4.97 s, and 125 and 148 a little inside it, as 4.17 and 4.93 s.
    for (const [from, to] of [[124, 149], [125, 148]] as const) {
      const anchor = { time: from / 30, end: to / 30 }, said = { start: +anchor.time.toFixed(2), end: +anchor.end.toFixed(2) };
      const plan = await planDialogueCuts({ tl, localPauses: false, anchor, cuts: [cut({ ...said, kind: "pause" })] }, sources);
      if (plan.outcome !== "ready") throw new Error(plan.outcome);
      expect(plan.decisions[0]).toMatchObject({ start: anchor.time, end: anchor.end });
      // A frame outside it is still refused.
      await expect(planDialogueCuts({ tl, localPauses: false, anchor, cuts: [cut({ start: (from - 1) / 30, end: said.end, kind: "pause" })] }, sources)).rejects.toThrow("fall outside the range");
    }
  });

  it.each([
    ["with a range given the same way", 80, 2.9, "start", { range: { start: 2.6667, end: 4.1667 } }],
    ["in a mark drawn to the ends of an edit, which has the times that edit was given", 80, 2.9, "start", { anchor: { time: 2.6667, end: 4.1667 } }],
    ["after footage to keep", 80, 2.9, "start", { keep: { start: 2, end: 2.6667 } }],
    ["before footage to keep", 79, 2.9, "end", { keep: { start: 4.1333, end: 4.4 } }],
    ["that opens on the end of a word", 20, 1.36, "start", {}],
  ] as const)("leaves none of a piece whose join is printed a hair inside it: %s", async (_name, frame, from, edge, { keep, ...limit }: { keep?: TimeRange; range?: TimeRange; anchor?: { time: number; end: number } }) => {
    const at = frame / 30, joins = { start: at, end: at + 1.5 };
    const { tl, sources } = laidOut([take(0, at, 0), take(from, from + 1.5, at), take(4.5, 5, at + 1.5)]);
    const { plan } = await whenSaved(planDialogueCuts({ tl, localPauses: false, ...limit, cuts: [
      cut({ start: +joins.start.toFixed(4), end: +joins.end.toFixed(4), kind: "coaching" }), ...(keep ? [cut({ ...keep, decision: "keep" })] : [])] }, sources));
    expect(plan.decisions).toMatchObject([{ review: false, [edge]: expect.closeTo(joins[edge], 3) }]);
  });

  it("lists what the plan keeps on purpose in timeline seconds, a keep by its words and a protected picture included", async () => {
    const { tl, sources } = fixture();
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [
      cut({ start: 4.2, end: 4.4, kind: "pause" }),
      // “first”, kept by its index: the range runs between the silences either side of the word.
      cut({ mediaId: "mic", fromWord: 1, toWord: 1, decision: "keep" }),
      cut({ start: 4.5, end: 4.9, kind: "pause", picture: "protect" }),
      cut({ start: .2, end: .6, kind: "pause", decision: "review" }),
    ] }, sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    // Only the cut and the review go to the engine.
    expect(plan.decisions.map(d => [d.start, d.end, d.review])).toEqual([[.2, .6, true], [4.2, 4.4, false]]);
    expect(plan.kept).toHaveLength(2);
    const [byWords, protectedPicture] = plan.kept;
    expect(byWords!.start).toBeGreaterThan(1.38);
    expect(byWords!.start).toBeLessThan(1.8);
    expect(byWords!.end).toBeGreaterThan(2.2);
    expect(byWords!.end).toBeLessThan(3.4);
    expect(protectedPicture).toEqual({ start: 4.5, end: 4.9 });
  });

  it("preserves keeps, saves a cut whose quote can't be verified with why, and rejects invalid plans", async () => {
    const { tl, sources } = fixture();
    expect(await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1, end: 2, decision: "keep" })] }, sources)).toEqual({ outcome: "preserved", kept: [{ start: 1, end: 2 }] });
    // The quote is the agent's own check; one the scan can't confirm is evidence on the cut, which saves as placed.
    const quoted = await whenSaved(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1.44, end: 1.78, kind: "coaching", productionQuote: "first" })] }, sources));
    expect(quoted.plan.decisions).toMatchObject([{ end: 1.78, review: false }]);
    expect(quoted.line).toMatchObject({ outcome: "cut", evidence: expect.stringContaining("Your productionQuote couldn't be checked against the scan") });
    await expect(planDialogueCuts({ tl, localPauses: false, cuts: [cut({ start: 1, end: 3 }), cut({ start: 2, end: 4 })] }, sources)).rejects.toThrow("cut 1 (2–4 s) overlaps cut 0 (1–3 s)");
    await expect(planDialogueCuts({ tl, localPauses: false, only: "pause", cuts: [cut({ start: 1, end: 2 })] }, sources)).rejects.toThrow(/only is "pause"/);
    await expect(planDialogueCuts({ tl, localPauses: true, range: { start: 0, end: 5 }, cuts: [cut({ start: 1, end: 2 })] }, sources)).rejects.toThrow(/only pauses/);
  });
});

describe("cutsReach", () => {
  it("says how far into each recording under them a part's cuts reach", () => {
    // A camera and a screen recording of the same take, synced, with an earlier cut already made at 20 s.
    const tl = emptyTimeline(createProject("Reach", { fps: 30 }).id);
    tl.tracks[0]!.clips = [makeMediaClip("screen", 2, 22, 0), makeMediaClip("screen", 32, 62, 20)];
    tl.tracks[1]!.clips = [makeMediaClip("camera", 0, 20, 0), makeMediaClip("camera", 30, 60, 20)];
    expect(cutsReach(tl, [])).toEqual(new Map());
    // A cut inside the first clip reaches its own end on both recordings.
    expect(cutsReach(tl, [{ start: 4, end: 6 }])).toEqual(new Map([["screen", 8], ["camera", 6]]));
    // The furthest cut counts, and one that runs to the end of the timeline reaches the end of the footage there.
    expect(cutsReach(tl, [{ start: 45, end: 50 }, { start: 4, end: 6 }])).toEqual(new Map([["screen", 62], ["camera", 60]]));
  });
});

describe("equivalent removals", () => {
  const t = (...texts: string[]) => texts.map(text => ({ text }));
  it("slides a removal along a restart while the same words play", () => {
    // sense because when, because when it: removing #1–#2 plays the same as #2–#3 or #3–#4.
    expect(equivalentShifts(t("sense", "because", "when,", "because", "when", "it"), 1, 2)).toEqual([0, 1, 2]);
    expect(equivalentShifts(t("sense", "because", "when,", "because", "when", "it"), 3, 4)).toEqual([0, -1, -2]);
    expect(equivalentShifts(t("a", "b", "c"), 1, 1)).toEqual([0]);
  });

  it("keeps the named performance for cut, review and keep and measures alternate indices on inspection", async () => {
    const p = createProject("Plan", { fps: 50 });
    p.media = [{ id: "mic", kind: "audio", name: "Mic", path: "mic.wav", hasAudio: true } satisfies MediaAsset];
    const tl = emptyTimeline(p.id);
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 5, 0)];
    // “sense because when, because when it”: no pause before the first try, a pause after it and after the second.
    const said = [["sense", .5, .9], ["because", .9, 1.2], ["when,", 1.2, 1.4], ["because", 1.8, 2.1], ["when", 2.1, 2.3], ["it", 2.8, 3]]
      .map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start <= i / 50 && i / 50 < w.end) ? .12 : .001);
    const edges = joinEvidence(said, { from: 0, to: 5, peaks: rms, rms, speechActivity: [{ start: .5, end: 1.4 }, { start: 1.8, end: 2.3 }, { start: 2.8, end: 3 }] });
    const sources: DialoguePlanSources = { evidence: new DialogueEvidence(), pages: () => [{ mediaId: "mic", start: 0, end: 5, edges }], project: async () => p,
      words: async () => said, measure: async () => {} };
    const ref = { mediaId: "mic", fromWord: 1, toWord: 2 };
    const inspected = await resolveCutRange(tl, ref, "Range", sources, true);
    expect(inspected).toMatchObject({ words: "because when,", problems: expect.any(Array),
      alternativeWordRanges: expect.arrayContaining([expect.objectContaining({ fromWord: 3, toWord: 4, problems: [], dips: [] })]) });
    expect(inspected.end).toBeLessThan(said[3]!.start);
    for (const decision of ["cut", "review", "keep"] as const) {
      const plan = await planDialogueCuts({ tl, cuts: [cut({ ...ref, decision })], localPauses: false }, sources);
      // A cut to apply with an edge in sound comes back with the range Scarlet placed.
      const actual = plan.outcome === "ready" ? plan.decisions[0]! : plan.outcome === "needsRevision" ? plan.disputedEdges[0]! as TimeRange : plan.kept![0]!;
      expect(actual.start).toBeLessThan(said[2]!.start);
      expect(actual.end).toBeLessThan(said[3]!.start);
    }
    const chosen = await planDialogueCuts({ tl, cuts: [cut({ mediaId: "mic", fromWord: 3, toWord: 4 })], localPauses: false }, sources);
    expect(chosen).toMatchObject({ outcome: "ready", decisions: [{ review: false }] });
    if (chosen.outcome !== "ready") throw new Error(chosen.outcome);
    expect(chosen.decisions[0]!.start).toBeGreaterThan(1.4);
    expect(chosen.decisions[0]!.end).toBeGreaterThan(2.3);
  });

  it("reads what a join plays across the clips either side, and finds the words a call's note quotes away from its cut", async () => {
    const { tl, sources } = fixture();
    // "I gave it a very simple prompt. I want it, I wanted to know is it able to, is it able to build", one word a
    // quarter second, played by two clips with a pause cut out between "know" and the first "is".
    const said = "I gave it a very simple prompt I want it I wanted to know is it able to is it able to build".split(" ")
      .map((text, i) => ({ text, start: i * .25, end: i * .25 + .2 }));
    tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 3.3, 0), makeMediaClip("mic", 3.3, 6, 3.5)];
    const words = async () => said;
    // The cut takes "it a very simple" out: 0.5–1.5 s.
    const cutRange = { start: .45, end: 1.45 };
    expect(await joinPlays(tl, await sources.project(), cutRange, words, 3)).toBe("… I gave ‖ prompt I want …");
    const near = await timelineWordsNear(tl, await sources.project(), cutRange, words, 18);
    // Kept, the cut plays its own words between the ones either side. A long passage keeps its two ends.
    expect(keptText(near, cutRange)).toBe("… I gave it a very simple prompt I want …");
    expect(keptText(near, cutRange, 2, 2)).toBe("… I gave it … simple prompt I …");
    expect(keptText(near, { start: 1.46, end: 1.49 })).toBe("");
    // "is it able to build" starts 3.5 s after the cut; "very simple" is inside it and "prompt I want" beside it.
    expect(quotesAwayFromCut("Keep the completed ‘is it able to build’ question and listen for the start of ‘it.’", near, cutRange))
      .toEqual(["is it able to build"]);
    expect(quotesAwayFromCut("Cut the second ‘very simple’ and land on “prompt I want.” Listen for the start of ‘prompt.’", near, cutRange)).toEqual([]);
    // A line that begins beside the cut can run on past the reach, and an apostrophe is not a closing quote.
    expect(quotesAwayFromCut("Keep ‘prompt I want it I wanted to know is it able to.’ Then ‘gave it’s’ is fine.", near, cutRange)).toEqual(["gave it’s"]);
    // What the join plays, quoted across it, is about this cut.
    expect(quotesAwayFromCut("Listen to “I gave prompt I want” at the join.", near, cutRange)).toEqual([]);
  });
});

describe("restart cuts that run past the restart", () => {
  function sentence() {
    const { tl, sources } = fixture();
    // 0 this, 1 is, 2 absolutely, 3 beautiful., 4 The, 5 detail, 6 the, 7 the, 8 detail, 9 the, 10 spatial, 11 awareness
    const said = "this is absolutely beautiful. The detail, the, the detail, the spatial awareness".split(" ")
      .map((text, i) => ({ text, start: .4 * i + .05, end: .4 * i + .3 }));
    const rms = Array.from({ length: 250 }, (_, i) => said.some(w => w.start <= (i + .5) / 50 && (i + .5) / 50 < w.end) ? .1 : .001);
    sources.pages = () => [{ ...page, edges: joinEvidence(said, { from: 0, to: 5, rms, peaks: rms, speechActivity: said }) }];
    sources.words = async () => said;
    return (fromWord: number, toWord: number, more: Partial<DialogueCutInput> = {}) =>
      planDialogueCuts({ tl, localPauses: false, cuts: [cut({ mediaId: "mic", fromWord, toWord, ...more })] }, sources);
  }

  it("saves a cut that takes the end of the kept phrase with the restart, and reports the join as it plays", async () => {
    // Whether “beautiful.” goes is the model's call: the cut saves as placed and its gate line says what the join plays.
    const plan = sentence();
    const { plan: planned, line } = await whenSaved(plan(3, 7));
    expect(planned.decisions).toMatchObject([{ review: false }]);
    expect(line).toMatchObject({ outcome: "cut", takenWords: { side: "out", words: "beautiful." }, joinPlays: "…this is absolutely ‖ detail, the spatial awareness…",
      evidence: expect.stringContaining("the cut takes “beautiful.” from the end of what plays before it") });
  });

  it("doesn't report words the model says go on purpose, or a restart cut alone", async () => {
    const plan = sentence();
    expect((await whenSaved(plan(3, 7, { dropWords: "beautiful" }))).line?.takenWords).toBeUndefined();
    expect((await whenSaved(plan(4, 6))).line?.takenWords).toBeUndefined();
  });

  it("leaves a cut the editor will review to them", async () => {
    const plan = sentence();
    expect((await whenSaved(plan(3, 7, { decision: "review" }))).line?.takenWords).toBeUndefined();
  });

  it("accepts a word-addressed cut with resumeWith when the scan stretches the resuming word across a room-tone dip", async () => {
    const { tl, sources } = fixture();
    // Stored transcript has an abandoned syllable "con" before the retake "and this", separated by a 60 ms
    // room-tone dip (-60 dBFS) bridged by speechActivity. The scan omits "con" and stretches "and" backward across it.
    const transcript = [
      { text: "seen", start: .4, end: .7 },
      { text: "those", start: 1.4, end: 1.6 },
      { text: "con", start: 1.62, end: 1.84 },
      { text: "and", start: 1.90, end: 2.06 },
      { text: "this", start: 2.06, end: 2.24 },
    ];
    const scanWords = [
      { text: "seen", start: .4, end: .7 },
      { text: "those,", start: 1.4, end: 1.6 },
      { text: "and", start: 1.66, end: 2.06 },
      { text: "this", start: 2.06, end: 2.24 },
    ];
    const loud: Array<[number, number]> = [[.4, .7], [1.4, 1.6], [1.62, 1.84], [1.90, 2.24]];
    const rms = Array.from({ length: 250 }, (_, i) => loud.some(([a, b]) => i / 50 >= a - 1e-9 && i / 50 < b - 1e-9) ? .035 : .001);
    const scanned: JoinPage = {
      mediaId: "mic", start: 0, end: 5,
      edges: joinEvidence(scanWords, { from: 0, to: 5, rms, peaks: rms, speechActivity: [{ start: .38, end: .72 }, { start: 1.38, end: 2.26 }] }),
    };
    sources.pages = () => [scanned];
    sources.evidence.scans = [scanned];
    sources.words = async () => transcript;
    const plan = await planDialogueCuts({
      tl, localPauses: false,
      cuts: [cut({ mediaId: "mic", fromWord: 1, toWord: 2, resumeWith: "and this" })],
    }, sources);
    expect(plan.outcome).toBe("ready");
    if (plan.outcome !== "ready") return;
    expect(plan.decisions[0]).toMatchObject({ review: false });
    expect(plan.decisions[0]!.end).toBeGreaterThanOrEqual(1.84);
    expect(plan.decisions[0]!.end).toBeLessThanOrEqual(1.90);
  });

  it("chunks long pause kept-side speech checks within JOIN_WORD_SECONDS and still detects missed words", async () => {
    const { tl, sources } = laidOut([take(0, 20, 0)]);
    const transcript = [
      { text: "one", start: 1.0, end: 1.4 },
      { text: "two", start: 14.0, end: 14.4 },
    ];
    const spoken = [
      { text: "one", start: 1.0, end: 1.4 },
      { text: "actually", start: 6.2, end: 6.8 },
      { text: "two", start: 14.0, end: 14.4 },
    ];
    const loud: Array<[number, number]> = [[1.0, 1.4], [6.2, 6.8], [14.0, 14.4]];
    const rms = Array.from({ length: 1000 }, (_, i) => loud.some(([a, b]) => i / 50 >= a && i / 50 < b) ? .12 : .001);
    const scanned: JoinPage = { mediaId: "mic", start: 0, end: 20, edges: joinEvidence(transcript, { from: 0, to: 20, rms, peaks: rms, speechActivity: loud.map(([start, end]) => ({ start, end })) }) };
    sources.pages = () => [scanned];
    sources.words = async () => transcript;
    sources.sound = async (_id, range) => range.start <= 6.8 && range.end >= 6.2
      ? { seconds: 0.6, runs: [{ start: 6.2, end: 6.8 }] } : { seconds: 0, runs: [] };
    const windows: Array<[number, number]> = [];
    sources.readKeptWords = async (_id, _stream, from, to) => {
      windows.push([from, to]);
      if (to - from > 8.05) throw new Error("A kept-side reading covers up to 8 seconds");
      return spoken.filter(w => w.end > from && w.start < to);
    };
    const plan = await planDialogueCuts({ tl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 0, leave: 0.2 })] }, sources);
    expect(windows.length).toBeGreaterThan(1);
    for (const [from, to] of windows) expect(to - from).toBeLessThanOrEqual(8 + 1e-6);
    expect(plan).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining("says “one actually two”, where the transcript has “one two”") }] });

    // On a very long pause (3 minutes), skip silent middle stretches so only bounded active chunks are read.
    const longTl = laidOut([take(0, 190, 0)]).tl;
    const longTranscript = [{ text: "one", start: 1.0, end: 1.4 }, { text: "two", start: 181.0, end: 181.4 }];
    const longSpoken = [{ text: "one", start: 1.0, end: 1.4 }, { text: "middle", start: 90.2, end: 90.8 }, { text: "two", start: 181.0, end: 181.4 }];
    const longLoud: Array<[number, number]> = [[1.0, 1.4], [90.2, 90.8], [181.0, 181.4]];
    const longRms = Array.from({ length: 9500 }, (_, i) => longLoud.some(([a, b]) => i / 50 >= a && i / 50 < b) ? .12 : .001);
    const longPage: JoinPage = { mediaId: "mic", start: 0, end: 190, edges: joinEvidence(longTranscript, { from: 0, to: 190, rms: longRms, peaks: longRms, speechActivity: longLoud.map(([start, end]) => ({ start, end })) }) };
    sources.pages = () => [longPage];
    sources.words = async () => longTranscript;
    sources.sound = async (_id, range) => range.start <= 90.8 && range.end >= 90.2
      ? { seconds: 0.6, runs: [{ start: 90.2, end: 90.8 }] } : { seconds: 0, runs: [] };
    windows.length = 0;
    sources.readKeptWords = async (_id, _stream, from, to) => {
      windows.push([from, to]);
      if (to - from > 8.05) throw new Error("A kept-side reading covers up to 8 seconds");
      return longSpoken.filter(w => w.end > from && w.start < to);
    };
    const longPlan = await planDialogueCuts({ tl: longTl, localPauses: false, cuts: [cut({ kind: "pause", mediaId: "mic", afterWord: 0, leave: 0.2 })] }, sources);
    expect(windows.length).toBeLessThanOrEqual(4);
    expect(longPlan).toMatchObject({ outcome: "ready", decisions: [{ review: true, held: expect.stringContaining("middle") }] });
  });
});
