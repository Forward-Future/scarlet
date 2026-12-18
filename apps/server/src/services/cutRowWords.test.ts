import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
import { createProject, type Timeline, type Transcript } from "@scarlet/timeline";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { nameCutRowsByWords } from "./cutRowWords.js";

const said = "okay so the model the model is fast and it is cheap".split(" ");
// One word every half second, from 0 s.
const transcript = { id: "tr_1", segments: [{ start: 0, end: said.length / 2, text: said.join(" "),
  words: said.map((text, i) => ({ text, start: i / 2, end: i / 2 + 0.4 })) }] } as unknown as Transcript;
const ctx = { db: { prepare: () => ({ all: () => [] }) },
  repos: { projects: { listMedia: () => [{ id: "m1", transcriptId: "tr_1" }] }, transcripts: { get: () => transcript } } } as unknown as Ctx;
// The version before the cuts plays the recording whole.
const before = { tracks: [{ kind: "video", clips: [{ kind: "media", enabled: true, mediaId: "m1", sourceIn: 0, sourceOut: 30, timelineIn: 0 }] }] } as unknown as Timeline;
const edit = (label: string, start: number, end: number, extra: Partial<ThreadEdit> = {}): ThreadEdit =>
  ({ changeId: "chg_pass", spot: start, label, range: { start, end: start }, previous: [], beforeCut: { version: "v0", removed: { start, end } }, ...extra });

it("names a cut saved without a summary by the words beside it, so a pass's rows don't all read the same", () => {
  const rows = nameCutRowsByWords(ctx, "prj_1", [
    edit("Shortened a pause", 0.45, 0.5),
    edit("Cut a false start", 0.5, 1.9),
    edit("Shortened a pause", 4.95, 5),
    // Scarlet's own summary, and an edit that isn't named by its kind, stay as they are.
    edit("Cut the repeat", 0.9, 2.4, { summary: "Cut the repeat" }),
    edit("Punched in on Matt", 3, 4, { beforeCut: undefined }),
    // Footage a video built from the pieces to keep left out, which Scarlet named nothing for: by its words, or the ones before it.
    edit("Cut", 0.95, 2.4),
    edit("Cut", 4.95, 5),
  ], () => before).map(e => e.label);
  expect(rows).toEqual([
    "Shortened the pause after “okay”",
    "Cut a false start: “so the model”",
    "Shortened the pause after “and it”",
    "Cut the repeat",
    "Punched in on Matt",
    "Cut “the model the”",
    "Cut after “and it”",
  ]);
});

it("keeps the row by its kind where there are no words to name it by", () => {
  expect(nameCutRowsByWords(ctx, "prj_2", [edit("Shortened a pause", 40, 41)], () => before)[0]!.label).toBe("Shortened a pause");
});

it("keeps overlapping words whose midpoints land inside a retimed clip", () => {
  const id = "overlapping-words";
  const overlapping = { ...transcript, id, segments: [{ start: 0, end: 24, text: "", words: [
    { text: "long", start: 0, end: 24 }, { text: "earlier", start: 2, end: 4 },
    { text: "answer", start: 12, end: 13 }, { text: "outside", start: 13, end: 15 },
  ] }] };
  const live = { ...ctx, repos: { projects: { listMedia: () => [{ id: "m1", transcriptId: id }] },
    transcripts: { get: () => overlapping } } } as unknown as Ctx;
  const cut = { tracks: [{ kind: "video", clips: [{ kind: "media", enabled: true, mediaId: "m1",
    sourceIn: 10, sourceOut: 14, timelineIn: 5, speed: 2 }] }] } as unknown as Timeline;
  const [row] = nameCutRowsByWords(live, "prj_overlap", [edit("Cut", 5.8, 7.1)], () => cut);
  expect(row?.label).toBe("Cut “long answer”");
});

it("names a cut by the words that play there when its clip changes speed", () => {
  // The recording's first two seconds at 1x, then 2x: its third second plays from 2 to 2.5 s, and its fourth to 3 s.
  const faster = { tracks: [{ kind: "video", clips: [{ kind: "media", enabled: true, mediaId: "m1", sourceIn: 0, sourceOut: 6, timelineIn: 0,
    speedKeyframes: [{ time: 0, speed: 1, ease: "hold" }, { time: 2, speed: 2, ease: "hold" }] }] }] } as unknown as Timeline;
  expect(nameCutRowsByWords(ctx, "prj_faster", [edit("Cut", 2.5, 3.5)], () => faster)[0]!.label).toBe("Cut “is fast and it”");
});

it("names a cut by what is heard there: not by silent B-roll laid over it, and a clip played backwards by the words it plays", () => {
  const tour = { ...transcript, id: "tour", segments: [{ start: 0, end: 6, text: "",
    words: "welcome to the old studio tour with bob and his lamp".split(" ").map((text, i) => ({ text, start: i / 2 + 0.1, end: i / 2 + 0.5 })) }] };
  const live = { ...ctx, repos: { projects: { listMedia: () => [{ id: "m1", transcriptId: "tr_1" }, { id: "roll", transcriptId: "tour" }] },
    transcripts: { get: (id: string) => id === "tour" ? tour : transcript } } } as unknown as Ctx;
  const talk = before.tracks[0]!;
  const roll = (clip: object, track: object = {}) => ({ tracks: [talk, { kind: "video", clips: [{ ...talk.clips[0]!, mediaId: "roll", sourceOut: 6, ...clip }], ...track }] }) as unknown as Timeline;
  const named = (timeline: Timeline, project: string) => nameCutRowsByWords(live, project, [edit("Cut", 0.95, 2.4), edit("Shortened a pause", 1.95, 2)], () => timeline).map(e => e.label);
  expect(named(roll({ volume: 0 }), "prj_silent_clip")).toEqual(["Cut “the model the”", "Shortened the pause after “the model”"]);
  expect(named(roll({ volume: 1 }, { muted: true }), "prj_muted_track")).toEqual(["Cut “the model the”", "Shortened the pause after “the model”"]);
  expect(named(roll({ freezeFrame: true }), "prj_held")).toEqual(["Cut “the model the”", "Shortened the pause after “the model”"]);
  const backwards = { tracks: [{ ...talk, clips: [{ ...talk.clips[0]!, sourceOut: 6, reverse: true }] }] } as unknown as Timeline;
  expect(named(backwards, "prj_backwards")).toEqual(["Cut “it and fast”", "Shortened the pause after “it and”"]);
});

it("names a cut by the transcript's words as they are now, once a transcript still being aligned has its words placed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scarlet-cut-rows-"));
  const workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const { ctx: live } = workspace;
    const project = live.repos.projects.insert(createProject("Rows"));
    live.repos.projects.putMedia(project.id, { id: "m1", name: "mic", path: "mic.wav", kind: "audio", duration: 30, hasAudio: true, transcriptId: "trs_1" }, "ready");
    // Whisper's words come first, their times still rough while alignment places them: the same transcript is rewritten.
    const words = (texts: string[]) => [{ id: "seg_1", start: 0, end: texts.length / 2, text: texts.join(" "),
      words: texts.map((text, i) => ({ text, start: i / 2, end: i / 2 + 0.4 })) }];
    live.repos.transcripts.put({ id: "trs_1", projectId: project.id, mediaId: "m1", segments: words(["um", "okay", "so", "here"]), aligning: { through: 0 } });
    expect(nameCutRowsByWords(live, project.id, [edit("Shortened a pause", 0.95, 1)], () => before)[0]!.label).toBe("Shortened the pause after “um okay”");
    live.repos.transcripts.put({ id: "trs_1", projectId: project.id, mediaId: "m1", segments: words(["right", "then", "so", "here"]) });
    // A row named before, and one named for the first time, both read the words as placed.
    const rows = nameCutRowsByWords(live, project.id, [edit("Shortened a pause", 0.95, 1), edit("Shortened a pause", 1.45, 1.5)], () => before);
    expect(rows.map(r => r.label)).toEqual(["Shortened the pause after “right then”", "Shortened the pause after “then so”"]);
  } finally {
    await workspace.ctx.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
