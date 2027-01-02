import { describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, type TimeRange, type TranscriptWord } from "@scarlet/timeline";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { checkDialogueJoin, joinEvidence, type JoinPage } from "./dialogue-join.js";
import { planDialogueBatch, planDialogueCuts, resolveCutRange, type DialogueCutInput, type DialoguePlanSources } from "./dialogue-plan.js";

const said = (...list: Array<[number, number, string]>): TranscriptWord[] => list.map(([start, end, text]) => ({ start, end, text }));
const LENGTH = 10;
// The host asks, listens, says “um”, and answers.
const host = said([1, 1.4, "what"], [1.45, 1.8, "happened"], [1.85, 2.2, "next?"], [6, 6.3, "um"], [8, 8.4, "wow"], [8.45, 8.9, "really"]);
const guest = said([2.1, 2.6, "honestly"], [2.65, 3.1, "everything"], [3.15, 3.6, "broke"], [3.65, 4.2, "overnight"]);

function page(mediaId: string, words: TranscriptWord[], talk: TimeRange[] = words, voice: TimeRange[] = talk): JoinPage {
  const rms = Array.from({ length: LENGTH * 100 }, (_, i) => talk.some(v => v.start <= (i + .5) / 100 && (i + .5) / 100 < v.end) ? .12 : .001);
  return { mediaId, start: 0, end: LENGTH, edges: joinEvidence(words, { from: 0, to: LENGTH, peaks: rms, rms, speechActivity: voice.map(({ start, end }) => ({ start, end })) }) };
}

/** One microphone for each recording, each on a track of its own, as timeline_sync_multicam lays them out. */
function mics(recordings: Record<string, TranscriptWord[]>) {
  const project = createProject("Two mics", { fps: 30 });
  project.media = Object.keys(recordings).map(id => ({ id, kind: "audio", name: id, path: `${id}.wav`, hasAudio: true, duration: LENGTH }));
  const tl = emptyTimeline(project.id);
  tl.tracks = Object.keys(recordings).map((id, i) => ({ ...makeTrack("audio", id, `a${i}`), clips: [makeMediaClip(id, 0, LENGTH, 0)] }));
  const pages = Object.entries(recordings).map(([id, words]) => page(id, words));
  const measured: Array<{ mediaId: string; t: number }> = [];
  const sources: DialoguePlanSources = { evidence: new DialogueEvidence(), pages: () => pages, project: async () => project,
    words: async id => recordings[id] ?? null, measure: async points => { measured.push(...points); } };
  return { project, tl, pages, sources, measured };
}
type Mics = ReturnType<typeof mics>;

const cut = (c: Partial<DialogueCutInput> = {}): DialogueCutInput => ({ kind: "filler", decision: "cut", reason: "Filler.", mediaId: "host", fromWord: 3, toWord: 3, ...c });
const repeat = (f: Mics, words = host, i = 3): DialogueCutInput => ({ kind: "retake", decision: "cut", reason: "Said twice.",
  occurrence: { mediaId: "host", clipId: f.tl.tracks[0]!.clips[0]!.id, words: [words[i]!], before: words[i - 1], after: words[i + 1] } });

async function saved(f: Mics, asked: DialogueCutInput, unsureJoins?: "cut") {
  const plan = await planDialogueCuts({ tl: f.tl, localPauses: false, cuts: [asked], unsureJoins }, f.sources);
  if (plan.outcome !== "ready") throw new Error(`Not saved: ${JSON.stringify(plan)}`);
  return { ...plan.decisions[0]!, evidence: String(plan.gate.get(0)?.evidence ?? "") };
}

/** What dialogue_check_join makes of a word reference: edges placed cleanly stand, any other goes through the join check. */
async function checked(f: Mics, asked: DialogueCutInput) {
  const resolved = await resolveCutRange(f.tl, asked, "Range", f.sources, true);
  if (!("dips" in resolved)) throw new Error("Not a word reference");
  const range = { start: resolved.start, end: resolved.end };
  return { ...resolved, join: resolved.problems.length ? checkDialogueJoin(f.tl, f.project, range, f.pages, resolved.spoken) : { ...range, status: "unchanged" } };
}

describe("a word cut beside speech on another microphone", () => {
  it("starts after what the other speaker said in the quiet before the named word", async () => {
    const alone = await saved(mics({ host }), cut());
    expect(alone.start).toBeLessThan(2.3);
    const f = mics({ host, guest });
    const placed = await saved(f, cut());
    expect(placed).toMatchObject({ review: false, end: alone.end });
    expect(placed.start).toBeGreaterThan(4.2);
    expect(placed.start).toBeLessThan(4.4);
    expect(placed.evidence).toContain("“overnight”, said on guest");
    // Where the same cut typed in seconds goes.
    const typed = await saved(f, { kind: "filler", decision: "cut", reason: "Filler.", start: 5.9, end: 6.4 });
    expect(placed.start).toBeCloseTo(typed.start, 2);
    expect(f.measured.some(m => m.mediaId === "guest")).toBe(true);
  });

  it("ends before what the other speaker says after it, with the pause asked for", async () => {
    const f = mics({ host, guest: said([7, 7.5, "right"], [7.55, 7.9, "exactly"]) });
    const placed = await saved(f, cut());
    expect(placed.review).toBe(false);
    expect(placed.end).toBeGreaterThan(6.8);
    expect(placed.end).toBeLessThan(7);
    const longer = await saved(mics({ host, guest }), cut({ leave: .6 }));
    expect(longer.start).toBeCloseTo(4.75, 1);
  });

  it("keeps a repeated occurrence clear of it too", async () => {
    const f = mics({ host, guest });
    const placed = await saved(f, repeat(f));
    expect(placed.review).toBe(false);
    expect(placed.start).toBeGreaterThan(4.2);
    expect(placed.start).toBeLessThan(4.4);
  });

  it("does not run to the clip's edge through it when the speaker has no word before or after", async () => {
    const f = mics({ host: said([6, 6.3, "um"]), guest: [...guest, ...said([7, 7.5, "right"])] });
    const placed = await saved(f, cut({ fromWord: 0, toWord: 0 }));
    expect(placed.review).toBe(false);
    expect(placed.start).toBeGreaterThan(4.2);
    expect(placed.end).toBeLessThan(7);
  });

  it("reads the other recording through its offset and speed", async () => {
    // The guest's 1–2 s plays at 4–4.5 s.
    const f = mics({ host, guest: said([1, 2, "overnight"]) });
    f.tl.tracks[1]!.clips = [makeMediaClip("guest", 0, 10, 3.5, { speed: 2 })];
    const placed = await saved(f, cut());
    expect(placed.start).toBeGreaterThan(4.5);
    expect(placed.start).toBeLessThan(4.7);
  });

  it("saves beside a keep of the other speaker's words", async () => {
    const f = mics({ host, guest });
    const plan = await planDialogueCuts({ tl: f.tl, localPauses: false, cuts: [cut(), cut({ mediaId: "guest", fromWord: 0, toWord: 3, decision: "keep" })] }, f.sources);
    if (plan.outcome !== "ready") throw new Error(plan.outcome);
    expect(plan.kept[0]!.start).toBeLessThanOrEqual(2.2);
    expect(plan.kept[0]!.end).toBeGreaterThan(4.2);
    expect(plan.decisions[0]!.start).toBeGreaterThanOrEqual(plan.kept[0]!.end);
  });

  it("goes by the word's timing where the other recording wasn't measured", async () => {
    const f = mics({ host, guest });
    f.pages.pop();
    const placed = await resolveCutRange(f.tl, cut(), "cut", f.sources);
    expect(placed.start).toBeGreaterThan(4.2);
    expect(placed.start).toBeLessThan(4.4);
  });
});

describe("a word cut whose edge falls inside another speaker's word", () => {
  // The guest talks on into the host's “um”.
  const over = said([5, 5.5, "and"], [5.5, 6.2, "then"]);

  it("is held as inside a word, whatever unsureJoins says", async () => {
    for (const unsure of [undefined, "cut"] as const) {
      const f = mics({ host, guest: over });
      for (const asked of [cut(), repeat(f)]) {
        const held = await saved(f, asked, unsure);
        expect(held).toMatchObject({ review: true, inWord: true });
        expect(held.start).toBeGreaterThan(5.5);
        expect(held.held).toContain("then");
      }
    }
  });

  it("is held when the other speaker starts before the named word ends", async () => {
    const held = await saved(mics({ host, guest: said([6.1, 6.8, "wait"], [6.8, 7.3, "what"]) }), cut(), "cut");
    expect(held).toMatchObject({ review: true, inWord: true });
    expect(held.held).toContain("wait");
  });

  it("is held where the join check can't measure that recording", async () => {
    const f = mics({ host, guest: over });
    f.pages[1] = page("guest", over, over, []);
    expect(await saved(f, cut(), "cut")).toMatchObject({ review: true, inWord: true, held: expect.stringContaining("“then”") });
  });

  it("goes through the join check in dialogue_check_join", async () => {
    const clear = await checked(mics({ host, guest }), cut());
    expect(clear.problems).toEqual([]);
    expect(clear.start).toBeGreaterThan(4.2);
    const inside = await checked(mics({ host, guest: over }), cut());
    expect(inside.problems).toEqual([expect.stringContaining("inside “then”")]);
    expect(inside.join).toMatchObject({ status: "review", inWord: ["start"] });
  });

  it("applies when the other speaker's word lies under the named words", async () => {
    const alone = await saved(mics({ host }), cut());
    expect(await saved(mics({ host, guest: said([6.05, 6.25, "yes"]) }), cut())).toMatchObject({ start: alone.start, end: alone.end, review: false });
  });
});

describe("a word cut beside another recording of the same voice", () => {
  // Running speech on one side, so an edge sits between two words said straight through.
  const talk = said([1, 1.4, "so"], [1.4, 1.8, "basically"], [1.8, 2.2, "we"], [2.2, 2.6, "started"], [4, 4.4, "um"], [5.5, 5.9, "building"], [5.9, 6.3, "houses"], [6.3, 6.7, "today"]);
  const shifted = (by: number, words = talk) => words.map(w => ({ ...w, start: w.start + by, end: w.end + by }));
  const outcome = async (f: Mics, asked: DialogueCutInput) => { const { start, end, review } = await saved(f, asked); return { start, end, review }; };
  const each = (f: Mics) => [cut({ fromWord: 2, toWord: 2 }), cut({ fromWord: 3, toWord: 3 }), cut({ fromWord: 4, toWord: 4 }), cut({ fromWord: 5, toWord: 5 }), repeat(f, talk, 3)];

  it.each<[string, TranscriptWord[]]>([
    ["the same words", talk],
    ["the same words timed a little later", shifted(.08)],
    ["the same words timed a little earlier", shifted(-.08)],
    ["words spelled otherwise", shifted(.08, talk).map(w => ({ ...w, text: ({ basically: "Basically,", started: "start", um: "uh", houses: "house" } as Record<string, string>)[w.text] ?? w.text }))],
  ])("is placed as with one recording: %s", async (_name, copy) => {
    const alone = mics({ host: talk }), both = mics({ host: talk, camera: copy });
    for (const [i, asked] of each(alone).entries()) expect(await outcome(both, each(both)[i]!)).toEqual(await outcome(alone, asked));
  });

  it("is placed as with one recording when the same media plays on two tracks", async () => {
    const alone = mics({ host: talk }), both = mics({ host: talk });
    both.tl.tracks.push({ ...makeTrack("audio", "copy", "a9"), clips: [makeMediaClip("host", 0, LENGTH, 0)] });
    for (const [i, asked] of each(alone).entries()) expect(await outcome(both, each(both)[i]!)).toEqual(await outcome(alone, asked));
  });

  it.each(["yes", "no"])("keeps a distinct reply after a question ending in the same word or another word (%s)", async reply => {
    const question = said([1, 1.5, "did"], [1.55, 1.8, "you"], [2, 2.3, "say"], [2.35, 2.7, "yes?"], [6, 6.3, "um"], [8, 8.4, "okay"]);
    const f = mics({ host: question, guest: said([2.9, 3.4, reply]) });
    const placed = await saved(f, cut({ fromWord: 4, toWord: 4 }));
    expect(placed.review).toBe(false);
    expect(placed.start).toBeGreaterThan(3.4);
    expect(placed.start).toBeLessThan(3.6);
    expect(placed.evidence).toContain(`“${reply}”, said on guest`);
  });

  it("keeps a distinct reply before the host echoes it even when the guest mic also picks up the host", async () => {
    const f = mics({ host, guest: [...host.slice(0, 3), ...said([7.4, 7.85, "wow"]), ...host.slice(4)] });
    const placed = await saved(f, repeat(f));
    expect(placed.end).toBeLessThan(7.4);
    expect(placed.end).toBeGreaterThan(7.2);
    expect(placed.evidence).toContain("“wow”, said on guest");
  });

  it("protects a distinct reply overlapping just the tail of the host’s word", async () => {
    const f = mics({ host, guest: said([2.15, 2.7, "next"]) });
    expect((await saved(f, cut())).start).toBeGreaterThan(2.7);
  });

  it("still keeps clear of the other speaker when their microphone also picks up this voice", async () => {
    const f = mics({ host, guest: [...host.slice(0, 2), ...guest, host[3]!, ...host.slice(4)] });
    const placed = await saved(f, cut());
    expect(placed.review).toBe(false);
    expect(placed.start).toBeGreaterThan(4.2);
    expect(placed.start).toBeLessThan(4.4);
  });

  it("ignores a muted microphone and one with no transcript", async () => {
    const alone = await outcome(mics({ host }), cut());
    const muted = mics({ host, guest });
    muted.tl.tracks[1]!.muted = true;
    expect(await outcome(muted, cut())).toEqual(alone);
    const unread = mics({ host, guest: [] });
    unread.pages[1] = page("guest", [], guest);
    expect(await outcome(unread, cut())).toEqual(alone);
  });
});

describe("a pause named by its word beside another microphone", () => {
  const pause: DialogueCutInput = { kind: "pause", decision: "cut", reason: "Long wait.", mediaId: "host", afterWord: 2, leave: .3 };

  it("is set aside alone when the other speaker talks through it", async () => {
    const f = mics({ host, guest });
    const { plan, setAside } = await planDialogueBatch({ tl: f.tl, localPauses: false, cuts: [pause, { ...pause, afterWord: 3 }] }, f.sources);
    expect(setAside).toMatchObject({ cuts: [0] });
    expect(setAside!.disputedEdges[0]!.reason).toMatch(/It holds “everything broke overnight”.*in guest\).*Whether those words play is yours to decide/);
    expect(plan).toMatchObject({ outcome: "ready", removals: [{ input: 1 }] });
  });

  it("is trimmed as before beside a recording of the same voice", async () => {
    const alone = await saved(mics({ host }), pause);
    const f = mics({ host, camera: host.map(w => ({ ...w, start: w.start + .05, end: w.end + .05 })) });
    f.sources.sound = async (id, range) => id === "camera" ? { seconds: .1, runs: [{ start: range.start + .5, end: range.start + .6 }] } : { seconds: 0, runs: [] };
    expect(await saved(f, pause)).toEqual(alone);
  });
});
