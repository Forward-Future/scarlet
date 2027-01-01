// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVISED_CHECK, Task, type ThreadEdit } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, makeTrack, type Change, type Timeline } from "@scarlet/timeline";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads, type Thread } from "../../lib/threads";
import { useProjectStore } from "../../stores/project";
import { useShownCutStore } from "../../stores/shownCut";
import { RailStore, ReviewRailContext, useRowWords, type RailRow } from "./railStore";
import type { ChatActions, OpenList, OpenPass } from "./types";
import { PassSummary, ThreadResult } from "./PassSummary";

type Edit = Omit<ThreadEdit, "at">;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let store: RailStore;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  store = new RailStore();
});

afterEach(async () => {
  await act(async () => root.unmount());
  store.dispose();
  container.remove();
  vi.unstubAllGlobals();
});

const actions: ChatActions = {
  listen: vi.fn(), play: vi.fn(), playEdit: vi.fn(), openEdit: vi.fn(), review: vi.fn(), stopShowing: vi.fn(),
  lightMark: vi.fn(), reply: vi.fn(), revise: vi.fn(),
};

const db = buildDb();
const base = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
const task = (id: string, over: object = {}) => Task.parse({ id, projectId: PRJ, kind: "edit", agent: "claude", instruction: "Polish it", state: "done",
  createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:00:00.000Z", ...over });
const change = (id: string, over: object = {}): Change => ({ ...base, id, taskId: "task_words", noteIds: [], description: "Polished it.", ops: [], ...over } as Change);
const edit = (changeId: string, spot: number, label: string, start: number, end: number, over: Partial<Edit> = {}): Edit =>
  ({ changeId, spot, label, range: { start, end }, previous: [], ...over });

/** A cut with a voice, a picture over it, captions and music, so every way of describing an edit has something to read. */
function working(music = 0.5): Timeline {
  const main = makeTrack("video", "V1"), over = makeTrack("video", "V2"), sound = makeTrack("audio", "A1"), words = makeTrack("caption", "Subtitles");
  for (let i = 0; i < 20; i++) main.clips.push({ ...makeMediaClip("med_cam", i * 10, i * 10 + 10, i * 10), id: `main_${i}` });
  Object.assign(main.clips[2]!, { transitionIn: { type: "dissolve", duration: 0.5 } });
  Object.assign(main.clips[3]!, { transform: { scale: 1.2, x: 0, y: 0 } });
  Object.assign(main.clips[4]!, { speed: 2 });
  over.clips.push({ ...makeMediaClip("med_pic", 0, 5, 50), id: "over_0", opacity: 0.6 } as never);
  sound.clips.push({ ...makeMediaClip("med_music", 0, 30, 60), id: "music", volume: music } as never);
  words.clips.push({ id: "cap", kind: "caption", enabled: true, timelineIn: 100, timelineOut: 103, text: "Welcome back" } as never);
  return { ...emptyTimeline(PRJ), version: "ver_words", tracks: [main, over, sound, words] };
}

const media = [{ id: "med_cam", name: "camera.mp4" }, { id: "med_pic", name: "skyline.mp4", kind: "video" }, { id: "med_music", name: "song.mp3" }];

function show(timeline: Timeline) {
  const current = useProjectStore.getState().current;
  useProjectStore.setState({ current: { ...current, id: PRJ, media, project: { ...current?.project, settings: { fps: 30 } }, timeline, tasks: [], changes: [] } as never });
  useShownCutStore.setState({ projectId: PRJ, head: "ver_words", timeline });
}

function Request({ pass, thread, edits, rejected, open }: { pass?: boolean; thread: Thread; edits: Edit[]; rejected?: Edit[]; open?: OpenPass }) {
  const list = useState<OpenList>(undefined);
  const listedNeed = useRef(new Set<string>());
  const Block = pass ? PassSummary : ThreadResult;
  return <ReviewRailContext.Provider value={store}>
    <Block projectId={PRJ} thread={thread} edits={edits} rejected={rejected} actions={open ? { ...actions, pass: open } : actions} list={list} listedNeed={listedNeed} listLoaded />
  </ReviewRailContext.Provider>;
}
const draw = (props: Parameters<typeof Request>[0]) => act(async () => root.render(<Request {...props} />));

/** What an open conversation says about a row with no note of its own: the detail, or else the summary. */
const words = (row: RailRow) => { const { meta, detail } = row.tip?.() ?? {}; return [row.label, meta, detail]; };
const allWords = () => {
  const { you, low, working: busy, done } = store.view().sections;
  return [...you, ...low, ...busy, ...done].sort((a, b) => a.at - b.at || a.label.localeCompare(b.label)).map(words);
};

function manyKinds() {
  const changes = [
    change("chg_ops", { ops: [
      { op: "updateClip", clipId: "main_3", patch: { transform: { scale: 1.2, x: 0, y: 0 } } },
      { op: "updateClip", clipId: "music", patch: { volume: 0.5 } },
      { op: "rippleDelete", start: 12, end: 14.5 },
      { op: "updateClip", clipId: "cap", patch: { text: "Welcome back" } },
    ] }),
    change("chg_whole"),
  ];
  const revising = task("task_revise", { state: "running", context: { threadId: "task_words", changeId: "chg_whole", editIndex: 9, message: "Slower" }, createdAt: "2026-11-24T10:05:00.000Z" });
  const thread = buildThreads({ changes, tasks: [task("task_words", { changeIds: changes.map(c => c.id) }), revising], notes: [] }).find(t => t.changes.length === 2)!;
  const edits = [
    edit("chg_ops", 0, "Cut the false start", 12, 12, { kind: "cut" }),
    edit("chg_ops", 1, "Punch in on the point", 30, 40, { kind: "zoom", check: "Is it too tight?" }),
    edit("chg_ops", 2, "Lower the music", 60, 90, { kind: "audio" }),
    edit("chg_ops", 3, "Fix the caption", 100, 103, { kind: "text", decision: "kept" } as never),
    edit("chg_whole", 0, "Cut the repeat", 5, 5, { kind: "cut", beforeCut: { version: "ver_0", removed: { start: 5, end: 9 } } as never }),
    edit("chg_whole", 1, "Restored the laugh", 15, 17, { kind: "restore" }),
    edit("chg_whole", 2, "Dissolve into the demo", 20, 20, { kind: "transition" }),
    edit("chg_whole", 3, "Speed up the setup", 40, 45, { kind: "speed" }),
    edit("chg_whole", 4, "Skyline cutaway", 50, 55, { kind: "broll" }),
    edit("chg_whole", 5, "Find a product shot", 70, 70, { marker: true, todo: "Drop in the product shot from Alex." }),
    edit("chg_whole", 6, "Check the slide", 80, 82, { onlyCheck: true, check: "Is the slide readable?" }),
    edit("chg_whole", 7, "Title card", 110, 114, { kind: "graphic", previous: [{ changeId: "chg_old", spot: 0 }], check: REVISED_CHECK }),
    edit("chg_whole", 8, "Moved the answer up", 120, 126, { kind: "move" }),
    edit("chg_whole", 9, "Ease the push in", 130, 134, { kind: "zoom" }),
    edit("chg_whole", 10, "Tightened", 140, 144, { recheck: true, check: "The breath might clip." } as never),
    edit("chg_whole", 11, "Added a screen recording", 150, 154, { kind: "insert" }),
    edit("chg_whole", 12, "Lift the voice", 100, 103),
  ];
  const rejected = [
    edit("chg_whole", 20, "Cut the aside", 160, 162, { kind: "cut", rejected: true }),
    edit("chg_whole", 21, "Zoom on the logo", 170, 172, { kind: "zoom", rejected: true }),
    edit("chg_whole", 22, "Put back the pause", 180, 181, { kind: "restore", rejected: true }),
  ];
  return { thread, edits, rejected };
}

describe("what an open conversation says about a row", () => {
  it("reads the same for every kind of edit a request made", async () => {
    show(working());
    await draw(manyKinds());
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Cut the repeat",
          "Cut 0:05 – 0:09 · 4.0 s",
          undefined,
        ],
        [
          "Cut the false start",
          "Cut 0:12 – 0:14 · 2.5 s",
          undefined,
        ],
        [
          "Restored the laugh",
          "Put back · +2.0 s",
          undefined,
        ],
        [
          "Dissolve into the demo",
          "Dissolve transition · 0.5 s",
          undefined,
        ],
        [
          "Punch in on the point",
          "Zoom to 120%",
          "Is it too tight?",
        ],
        [
          "Speed up the setup",
          "2× faster",
          undefined,
        ],
        [
          "Skyline cutaway",
          "B-roll · 60% opacity · 5.0 s",
          undefined,
        ],
        [
          "Lower the music",
          "Audio · quieter (−6 dB)",
          undefined,
        ],
        [
          "Find a product shot",
          "To do",
          "Drop in the product shot from Alex.",
        ],
        [
          "Check the slide",
          "Needs a look",
          "Is the slide readable?",
        ],
        [
          "Fix the caption",
          "Caption: “Welcome back” · 3.0 s",
          undefined,
        ],
        [
          "Lift the voice",
          "Caption: “Welcome back” · 3.0 s",
          undefined,
        ],
        [
          "Title card",
          "Graphic · 4.0 s",
          undefined,
        ],
        [
          "Moved the answer up",
          "Move · 6.0 s",
          undefined,
        ],
        [
          "Ease the push in",
          "Zoom · 4.0 s · Revising…",
          undefined,
        ],
        [
          "Tightened",
          "Lasts 4.0 s",
          "The breath might clip.",
        ],
        [
          "Added a screen recording",
          "Insert · +4.0 s",
          undefined,
        ],
        [
          "Cut the aside",
          "Rejected cut 2:40 – 2:42 · 2.0 s",
          undefined,
        ],
        [
          "Zoom on the logo",
          "Rejected · Zoom · 2.0 s",
          undefined,
        ],
        [
          "Put back the pause",
          "Rejected put back · +1.0 s",
          undefined,
        ],
      ]
    `);
  });

  it("reads the same for every kind of row in a dialogue pass", async () => {
    show(working());
    await draw({ pass: true, ...manyKinds() });
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Cut the repeat",
          "Cut 0:05 – 0:09 · 4.0 s",
          undefined,
        ],
        [
          "Cut the false start",
          "Cut 0:12 – 0:14 · 2.5 s",
          undefined,
        ],
        [
          "Restored the laugh",
          "Put back · +2.0 s",
          undefined,
        ],
        [
          "Dissolve into the demo",
          "Dissolve transition · 0.5 s",
          undefined,
        ],
        [
          "Punch in on the point",
          "Zoom to 120%",
          "Is it too tight?",
        ],
        [
          "Speed up the setup",
          "2× faster",
          undefined,
        ],
        [
          "Skyline cutaway",
          "B-roll · 60% opacity · 5.0 s",
          undefined,
        ],
        [
          "Lower the music",
          "Audio · quieter (−6 dB)",
          undefined,
        ],
        [
          "Find a product shot",
          "To do",
          "Drop in the product shot from Alex.",
        ],
        [
          "Check the slide",
          "Needs a look",
          "Is the slide readable?",
        ],
        [
          "Fix the caption",
          "Caption: “Welcome back” · 3.0 s",
          undefined,
        ],
        [
          "Lift the voice",
          "Caption: “Welcome back” · 3.0 s",
          undefined,
        ],
        [
          "Title card",
          "Graphic · 4.0 s",
          undefined,
        ],
        [
          "Moved the answer up",
          "Move · 6.0 s",
          undefined,
        ],
        [
          "Ease the push in",
          "Zoom · 4.0 s · Revising…",
          undefined,
        ],
        [
          "Tightened",
          "Lasts 4.0 s",
          "The breath might clip.",
        ],
        [
          "Added a screen recording",
          "Insert · +4.0 s",
          undefined,
        ],
        [
          "Cut the aside",
          "Rejected cut 2:40 – 2:42 · 2.0 s",
          undefined,
        ],
        [
          "Zoom on the logo",
          "Rejected · Zoom · 2.0 s",
          undefined,
        ],
        [
          "Put back the pause",
          "Rejected put back · +1.0 s",
          undefined,
        ],
      ]
    `);
  });

  it("reads the same for a pass's calls, revised and decided ones too, and for edits on one moment", async () => {
    show(working());
    const { thread } = manyKinds();
    const call = (index: number, over: object) => ({ index, n: index + 1, start: 10 * index + 1, at: 10 * index + 1, summary: `Call ${index}`, state: "open", version: 1, tag: "Cut", ...over });
    const open = { change: thread.changes[1]!, threadId: thread.id, openCall: vi.fn(), running: false, unchecked: false, scheduled: false, revising: false, deciding: false, error: "", apply: vi.fn(),
      calls: [
        call(0, { range: { start: 1, end: 3 }, length: 2, reason: "He says it twice." }),
        call(1, { state: "approved", length: 1.2 }),
        call(2, { state: "skipped", tag: "−0.8 s" }),
        call(3, { tag: "Check", length: 3, reason: "Keep the pause." }),
        call(4, { state: "revising", version: 2, run: task("task_run", { state: "running" }), earlier: { reason: "It clipped the word.", note: "Leave the breath" } }),
      ] } as unknown as OpenPass;
    const edits = [
      edit("chg_whole", 0, "Punch in", 50, 55, { kind: "zoom" }),
      edit("chg_whole", 1, "Skyline cutaway", 50, 55, { kind: "broll" }),
      edit("chg_whole", 2, "Duck the music", 50, 55, { kind: "dip" }),
    ];
    await draw({ pass: true, thread, edits, open });
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Call 0",
          "Cut 0:01 – 0:03 · 2.0 s",
          "He says it twice.",
        ],
        [
          "Call 1",
          "Cut 1.2 s · Kept",
          undefined,
        ],
        [
          "Call 2",
          "Cut 0.8 s · Rejected",
          undefined,
        ],
        [
          "Call 3",
          "Keep · 3.0 s",
          "Keep the pause.",
        ],
        [
          "Call 4",
          "Cut · Revising…",
          "Earlier: It clipped the word.
      You: “Leave the breath”",
        ],
        [
          "Skyline cutaway",
          "3 edits · Zoom, B-roll, Music dip",
          "Punch in
      Duck the music",
        ],
      ]
    `);
  });

  it("reads the same for edits the editor kept and for calls decided before their pass went in", async () => {
    show(working());
    const applied = change("chg_pass", { approvedSpots: [0, 1, 2],
      cutAssessments: [{ index: 0, start: 20, end: 22, verdict: "ask", summary: "Cut the cough" }, { index: 1, start: 30, end: 33, verdict: "ask", proposes: "keep", summary: "Leave the pause" }],
      cutChoices: [{ index: 0, choice: "keep", start: 20 }, { index: 1, choice: "keep", start: 30 }] });
    const thread = buildThreads({ changes: [applied], tasks: [task("task_words", { changeIds: [applied.id] })], notes: [] })[0]!;
    const edits = [
      edit(applied.id, 0, "Punch in", 50, 55, { kind: "zoom" }),
      edit(applied.id, 1, "Find a product shot", 70, 70, { marker: true, todo: "Drop in the product shot." }),
      edit(applied.id, 2, "Duck the music", 50, 55, { kind: "dip" }),
    ];
    await draw({ pass: true, thread, edits });
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Cut the cough",
          "Rejected cut 0:20 – 0:22 · 2.0 s",
          undefined,
        ],
        [
          "Leave the pause",
          "Kept cut 0:30 – 0:33 · 3.0 s",
          undefined,
        ],
        [
          "Duck the music",
          "2 edits · Zoom, Music dip · Kept",
          "Punch in",
        ],
        [
          "Find a product shot",
          "To do · Done",
          "Drop in the product shot.",
        ],
      ]
    `);
    await draw({ thread, edits });
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Duck the music",
          "Music dip · 5.0 s · Kept",
          undefined,
        ],
        [
          "Punch in",
          "Zoom · 5.0 s · Kept",
          undefined,
        ],
        [
          "Find a product shot",
          "To do · Done",
          "Drop in the product shot.",
        ],
      ]
    `);
  });

  it("reads the same for contiguous B-roll shown as one row, and for one edit two requests are about", async () => {
    const timeline = working();
    timeline.tracks[1]!.clips = [0, 1, 2, 3].map(i => ({ ...makeMediaClip("med_pic", i * 3, i * 3 + 3, 50 + i * 3), id: `shot_${i}` }));
    show(timeline);
    const { thread } = manyKinds();
    const edits = [0, 1, 2, 3].map(i => edit("chg_whole", i, `Shot ${i}`, 50 + i * 3, 53 + i * 3, { kind: "broll" }));
    await draw({ thread, edits });
    expect(allWords()).toMatchInlineSnapshot(`
      [
        [
          "Shot 0",
          "B-roll · 12 s",
          "Shot 0
      Shot 1
      and 2 more",
        ],
      ]
    `);
    const row = store.info(thread.id)!.rows[0]!;
    const other = (key: string, over: Partial<RailRow>): RailRow => ({ ...row, threadId: "other", threadOrder: 2, key, continuousBroll: false, brollSectionId: undefined, editKind: "zoom",
      rawLabel: "Punch in", label: "Punch in", stretch: { start: 150, end: 152 }, at: 150, displayAt: 150, clipIds: undefined, overlayClipIds: undefined, combinable: true, ...over });
    store.report("other", { threadOrder: 2, rows: [other("a/0", { tip: () => ({ meta: "Zoom to 120%", detail: "Too tight?" }) })] });
    store.report("later", { threadOrder: 3, rows: [other("b/0", { threadId: "later", threadOrder: 3, tip: undefined })] });
    const merged = store.view().sections.low.find(r => r.rows.length > 1 && r.label === "Punch in")!;
    expect(words(merged)).toEqual(["Punch in", "Zoom to 120%", "Too tight?"]);
  });
});

describe("drawing the edits column", () => {
  /** How many times a list of clips is read while a request with this many edits draws again on a new cut. */
  async function readsOn(pass: boolean, count: number) {
    show(working());
    const { thread } = manyKinds();
    const kinds = ["zoom", "audio", "text", "broll", "cut", "restore", "graphic", "speed"] as const;
    const edits = Array.from({ length: count }, (_, i) => edit(i % 2 ? "chg_ops" : "chg_whole", i, `Edit ${i}`, i * 5, i * 5 + 3, { kind: kinds[i % kinds.length] }));
    const rejected = Array.from({ length: count }, (_, i) => edit("chg_ops", 1000 + i, `Rejected ${i}`, i * 5, i * 5 + 3, { kind: "zoom", rejected: true }));
    await draw({ pass, thread, edits, rejected });
    const next = working(0.4);
    let reads = 0;
    for (const track of next.tracks) {
      const { clips } = track;
      Object.defineProperty(track, "clips", { get: () => { reads++; return clips; } });
    }
    await act(async () => show(next));
    await act(async () => {});
    expect(reads).toBeGreaterThan(0);
    const drawn = reads;
    // The words are still there to ask for, and are what reads the timeline a row at a time.
    allWords();
    expect(reads).toBeGreaterThan(drawn);
    return drawn;
  }

  it.each([["a request", false], ["a dialogue pass", true]])("reads the timeline no more often for many edits than for few in %s", async (_, pass) => {
    const few = await readsOn(pass, 4);
    expect(await readsOn(pass, 40)).toBe(few);
  });

  it("keeps an open conversation's words current when nothing else about its row changes", async () => {
    show(working());
    const { thread } = manyKinds();
    const edits = [edit("chg_whole", 0, "Lower the music", 60, 90, { kind: "audio" })];
    const Line = () => <p>{useRowWords(store.view().sections.low[0])}</p>;
    const heard = vi.fn();
    await act(async () => root.render(<Request thread={thread} edits={edits} />));
    const line = document.createElement("div");
    const lineRoot = createRoot(line);
    await act(async () => lineRoot.render(<ReviewRailContext.Provider value={store}><Line /></ReviewRailContext.Provider>));
    expect(line.textContent).toBe("Audio · quieter (−6 dB)");
    const stop = store.subscribe(heard);
    await act(async () => show(working(0.25)));
    expect(line.textContent).toBe("Audio · quieter (−12 dB)");
    expect(heard).not.toHaveBeenCalled();
    stop();
    await act(async () => lineRoot.unmount());
  });
});
