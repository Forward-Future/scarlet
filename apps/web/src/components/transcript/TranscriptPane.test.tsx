// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { makeMediaClip, timelineFromKeepRanges } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditPassage } from "../review/CutTranscript";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { usePlayerStore } from "../../stores/player";
import { useUiStore } from "../../stores/ui";
import { TranscriptPane } from "./TranscriptPane";
import { indexSearchWords } from "./transcriptSearch";
import { forgetTranscriptPages, transcriptChunks, useTranscriptWindow } from "./useTranscriptWindow";

const duration = 60;
const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const source = {...project.media[0]!, duration, transcriptId:"test-transcript"};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "settings").mockResolvedValue({settings:db.settings,transcriptionAvailable:true});
  vi.spyOn(api, "transcript").mockImplementation(async (_id, q) => {
    const from = q?.from ?? 0;
    return {id:"test-transcript",mediaId:source.id,segments:[{id:"segment-"+from,start:from,end:from+60,text:"Spoken words",
      words:Array.from({length:60},(_,i)=>({text:"word"+(from+i),start:from+i,end:from+i+1}))}]};
  });
  usePlayerStore.setState({time:0,duration,playing:false});
  useProjectStore.setState({status:"ready",current:{id:PRJ,project,timeline:null,media:[source],
    changes:[],notes:[],tasks:[],renders:[],taskEvents:{}}});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  // These tests give one transcript ID different words from test to test, which a real transcript never has.
  forgetTranscriptPages();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={source} onAsk={() => {}} /></MemoryRouter>));
}

it("reads both minutes of speech in a minute-long speed ramp", () => {
  const long = { ...source, duration: 240 };
  const clip = makeMediaClip(long.id, 60, 180, 20, { speedKeyframes: [
    { time: 0, speed: 1, ease: "linear" }, { time: 60, speed: 3, ease: "linear" },
  ] });
  const pages = transcriptChunks(undefined, [long], [{ trackId: "v1", clip }], 20, 80);
  expect(pages.map(p => [p.from, p.to])).toEqual([[60, 120], [120, 180]]);
});

it("reads the last source minute first when a clip plays backwards", () => {
  const long = { ...source, duration: 240 };
  const clip = makeMediaClip(long.id, 60, 240, 20, { reverse: true });
  const pages = (from: number, to: number) =>
    transcriptChunks(undefined, [long], [{ trackId: "v1", clip }], from, to).map(p => [p.from, p.to]);
  expect(pages(0, 80)).toEqual([[180, 240]]);
  expect(pages(140, 220)).toEqual([[60, 120]]);
  expect(pages(200, 220)).toEqual([]);
});

it("reads a finished transcript once, however often the column is mounted again for a new working cut", async () => {
  await mount();
  const read = vi.mocked(api.transcript).mock.calls.length;
  expect(read).toBeGreaterThan(0);
  expect(container.querySelector("[data-w]")!.textContent).toBe("word0");
  // A new working cut gives the column a new key: it is mounted again, and shows the words it had with nothing to wait for.
  const commits = vi.fn();
  await act(async () => root.render(<MemoryRouter><Profiler id="warm transcript" onRender={commits}>
    <TranscriptPane key="next" source={source} onAsk={() => {}} />
  </Profiler></MemoryRouter>));
  expect(commits).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-w]")!.textContent).toBe("word0");
  expect(api.transcript).toHaveBeenCalledTimes(read);
});

it("reads an hour in six requests and reuses its individual minutes, including speech crossing a boundary", async () => {
  const long = { ...source, duration: 3600 };
  const segments = [[10, 11], [59, 60], [59, 61], [60, 62], [599, 601], [3599, 3600]].map(([start, end], i) => ({
    id: String(i), start: start!, end: end!, text: String(i), words: [],
  }));
  vi.mocked(api.transcript).mockImplementation(async (mediaId, q) => ({
    id: long.transcriptId, mediaId, segments: segments.filter(s => s.end > q!.from! && s.start < q!.to!),
  }));
  function Passage({ start, end, audio = false }: { start: number; end: number; audio?: boolean }) {
    const { transcripts } = useTranscriptWindow(long, null, [long], { start, end }, audio);
    return <>{transcripts[0]?.segments.map(s => s.id).join(",")}</>;
  }
  await act(async () => root.render(<Passage start={0} end={3600} />));
  expect(container.textContent).toBe("0,1,2,3,4,5");
  const reads = () => vi.mocked(api.transcript).mock.calls.map(([, q]) => [q?.from, q?.to]);
  expect(reads()).toEqual(Array.from({ length: 6 }, (_, i) => [i * 600, (i + 1) * 600]));
  await act(async () => root.render(<Passage key="first" start={0} end={60} />));
  expect(container.textContent).toBe("0,1,2");
  await act(async () => root.render(<Passage key="second" start={60} end={120} />));
  expect(container.textContent).toBe("2,3");
  expect(reads()).toHaveLength(6);
  // A cut card that asks for per-input sound analysis still needs the original, short windows.
  await act(async () => root.render(<Passage key="card" start={0} end={120} audio />));
  expect(reads().slice(6)).toEqual([[0, 60], [60, 120], [120, 180]]);
});

it("skips removed minutes and rereads unfinished batches with their updated word times", async () => {
  const long = { ...source, duration: 360 };
  const timeline = timelineFromKeepRanges(PRJ, long.id, [{ start: 0, end: 120 }, { start: 240, end: 360 }]);
  let offset = 0;
  vi.mocked(api.transcript).mockImplementation(async (mediaId, q) => {
    const start = q!.from! + 59 + offset;
    return { id: long.transcriptId, mediaId, language: "en", aligning: { through: 10 }, segments: [
      { id: String(start), start, end: start + 2, text: "across", words: [{ text: "across", start, end: start + 2 }] },
    ] };
  });
  function Passage() {
    const { transcripts } = useTranscriptWindow(undefined, timeline, [long], { start: 0, end: Infinity });
    const t = transcripts[0];
    return <>{t?.language}/{t?.aligning?.through}/{t?.segments.map(s => s.words[0]?.start).join(",")}</>;
  }
  await act(async () => root.render(<Passage />));
  expect(container.textContent).toBe("en/10/59,299");
  offset = 0.25;
  await act(async () => root.render(<Passage key="reopened" />));
  expect(container.textContent).toBe("en/10/59.25,299.25");
  expect(vi.mocked(api.transcript).mock.calls.map(([, q]) => [q?.from, q?.to])).toEqual([[0, 120], [240, 360], [0, 120], [240, 360]]);
});

it("falls back to individual minutes if a combined read fails, so only the missing page needs a retry", async () => {
  vi.mocked(api.transcript).mockRejectedValueOnce(new Error("Combined read failed")).mockRejectedValueOnce(new Error("Missing minute"));
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={{ ...source, duration: 120 }} onAsk={() => {}} /></MemoryRouter>));
  expect(container.querySelector("[data-w]")!.textContent).toBe("word60");
  await act(async () => button("Retry transcript")!.click());
  expect(container.querySelectorAll("[data-w]")).toHaveLength(120);
  expect(vi.mocked(api.transcript).mock.calls.map(([, q]) => [q?.from, q?.to])).toEqual([[0, 120], [0, 60], [60, 120], [0, 60]]);
});

it("retries a missing page when the rest of the transcript is already visible", async () => {
  await mount(); // Cache the first minute.
  vi.mocked(api.transcript).mockRejectedValueOnce(new Error("Read failed"));
  await act(async () => root.render(<MemoryRouter><TranscriptPane key="long" source={{ ...source, duration: 120 }} onAsk={() => {}} /></MemoryRouter>));
  expect(container.querySelectorAll("[data-w]")).toHaveLength(60);
  expect(button("Retry transcript")).toBeDefined();
  await act(async () => button("Retry transcript")!.click());
  expect(container.querySelectorAll("[data-w]")).toHaveLength(120);
  expect(button("Retry transcript")).toBeUndefined();
  expect(vi.mocked(api.transcript).mock.calls.map(([, q]) => q?.from)).toEqual([0, 60, 60]);
});

it("reads words that are still being aligned again, since they move under the same transcript", async () => {
  const words = (from: number) => ({ id: "test-transcript", mediaId: source.id, aligning: { through: 0 }, segments: [{ id: "segment-" + from, start: from, end: from + 60,
    text: "Spoken words", words: [{ text: "word" + from, start: from, end: from + 1 }] }] });
  vi.mocked(api.transcript).mockImplementation(async (_id, q) => words(q?.from ?? 0));
  await mount();
  const read = vi.mocked(api.transcript).mock.calls.length;
  await act(async () => root.render(<MemoryRouter><TranscriptPane key="next" source={source} onAsk={() => {}} /></MemoryRouter>));
  expect(vi.mocked(api.transcript).mock.calls.length).toBe(read * 2);
});
const at = (n: number) => container.querySelector<HTMLElement>(`[data-w="${n}"]`)!;
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
async function search(text: string) {
  const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}

it.each(["a new transcript ID", "the same transcript ID after alignment"])("updates an open transcript and cut card with %s", async revision => {
  const short = { ...source, duration: 12 };
  const timeline = timelineFromKeepRanges(PRJ, short.id, [{ start: 0, end: 12 }]);
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [short], timeline } });
  let releaseOld!: () => void;
  const pending = new Promise<void>(resolve => { releaseOld = resolve; });
  let completed = false;
  const newId = revision === "a new transcript ID";
  vi.mocked(api.transcript).mockImplementation(async () => {
    const id = completed && newId ? "new-transcript" : short.transcriptId;
    const text = completed ? "replacement" : "original";
    if (!completed && newId) await pending;
    return { id, mediaId: short.id, ...(!completed && !newId && { aligning: { through: 0 } }),
      segments: [{ id: "s", start: 3, end: 4, text, words: [{ start: 3, end: 4, text }] }] };
  });
  function OpenPassages() {
    const media = useProjectStore(s => s.current!.media);
    return <><TranscriptPane source={media[0]} onAsk={() => {}} />
      <EditPassage timeline={timeline} media={media} range={{ start: 2, end: 5 }} length="0:03" /></>;
  }
  await act(async () => root.render(<MemoryRouter><OpenPassages /></MemoryRouter>));
  expect(api.transcript).toHaveBeenCalledTimes(2);
  const shown = () => [container.querySelector("[data-w]")?.textContent, container.querySelector(".edit-passage .review-removed")?.textContent];
  if (!newId) expect(shown()).toEqual(["original", "original"]);
  completed = true;
  const media = newId ? { ...short, transcriptId: "new-transcript" }
    : { ...short, lastTranscription: { completedAt: "2026-11-16T00:00:00.000Z", model: "Whisper" } };
  await act(async () => useProjectStore.getState().applyEvent({ type: "media.updated", projectId: PRJ, media }));
  expect(shown()).toEqual(["replacement", "replacement"]);
  await act(async () => releaseOld());
  expect(shown()).toEqual(["replacement", "replacement"]);
});

it("keeps word activation, range selection and timestamp buttons working with delegated input", async () => {
  await mount();
  await act(async () => at(4).dispatchEvent(new KeyboardEvent("keydown", {bubbles:true, key:"Enter"})));
  expect(usePlayerStore.getState().time).toBe(4);
  await act(async () => at(4).dispatchEvent(new KeyboardEvent("keydown", {bubbles:true, key:"ArrowRight", shiftKey:true})));
  expect(at(4).classList.contains("bg-hi-dim")).toBe(true);
  expect(at(5).classList.contains("bg-hi-dim")).toBe(true);
  expect(at(5)).toBe(document.activeElement);
  // Where the selection, a word and a turn are reads on the clock, as a position does everywhere: no frames after a dot.
  expect(container.querySelector(".transcript-chosen span")?.textContent).toBe("0:04 – 0:06");
  const turn = container.querySelector<HTMLButtonElement>(".reading-time")!;
  expect([turn.textContent, turn.getAttribute("aria-label")]).toEqual(["0:00", "Seek to 0:00"]);
  await act(async () => at(8).dispatchEvent(new MouseEvent("dblclick", {bubbles:true})));
  expect(at(8).classList.contains("bg-hi-dim")).toBe(true);
  expect(at(4).classList.contains("bg-hi-dim")).toBe(false);
  await act(async () => container.querySelector<HTMLButtonElement>(".reading-time")!.click());
  expect(usePlayerStore.getState().time).toBe(0);
});

it("keeps just the selected words lit when a drag shrinks, reverses and the missing first page arrives", async () => {
  vi.mocked(api.transcript).mockRejectedValueOnce(new Error("Retry")).mockRejectedValueOnce(new Error("Missing first minute"));
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={{ ...source, duration: 120 }} onAsk={() => {}} /></MemoryRouter>));
  const selected = () => [...container.querySelectorAll(".reading-passage .bg-hi-dim")].map(node => node.textContent);
  const mouse = (i: number, type: string) => act(async () => { at(i).dispatchEvent(new MouseEvent(type, { bubbles: true })); });
  await mouse(52, "mousedown");
  await mouse(56, "mouseover");
  expect(selected()).toEqual(["word112", "word113", "word114", "word115", "word116"]);
  await mouse(53, "mouseover");
  expect(selected()).toEqual(["word112", "word113"]);
  await mouse(51, "mouseover");
  await mouse(51, "mouseup");
  expect(selected()).toEqual(["word111", "word112"]);
  await search("word11");
  await act(async () => button("Retry transcript")!.click());
  expect(selected()).toEqual(["word111", "word112"]);
  expect(at(11).dataset.match).toBe("current");
  expect(at(111).dataset.match).toBe("");
  await act(async () => button("Clear")!.click());
  expect(selected()).toEqual([]);
});

it("places the playhead on a clicked word without playing, and says so on hover rather than offering to play", async () => {
  await mount();
  const play = vi.spyOn(player, "play");
  await act(async () => at(7).click());
  expect(usePlayerStore.getState().time).toBe(7);
  expect(play).not.toHaveBeenCalled();
  // Neither the words nor the list say a click plays: it doesn't.
  expect(at(7).title).toBe("0:07");
  const list = container.querySelector<HTMLElement>(".reading-scroll")!;
  expect(list.title).toMatch(/^Click a word to place the playhead there/);
  expect([at(7).title, list.title].join(" ")).not.toMatch(/\bplay\b|play from/i);
});

it("keeps unchanged matches marked while the search narrows and the current match moves", async () => {
  await mount();
  await search("word");
  expect(at(0).dataset.match).toBe("current");
  const unchanged = vi.spyOn(at(11), "setAttribute");
  await search("word1");
  expect(at(0).dataset.match).toBeUndefined();
  expect(at(1).dataset.match).toBe("current");
  expect(at(11).dataset.match).toBe("");
  expect(unchanged).not.toHaveBeenCalledWith("data-match", "");
});

it("underlines only the searched words when the search holds a mark that is no word", async () => {
  // "a -": the dash is no word, so each match is the one word, not that word and the one after it.
  expect(indexSearchWords([{ word: { text: "a" } }, { word: { text: "-" } }])("a -")).toEqual([0]);
  await mount();
  await search("word4 -");
  expect(at(4).hasAttribute("data-match")).toBe(true);
  expect(at(5).hasAttribute("data-match")).toBe(false);
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 11");
  // Two words are each underlined, the match being the pair.
  await search("word4 word5");
  expect([at(4), at(5), at(6)].map(w => w.hasAttribute("data-match"))).toEqual([true, true, false]);
});

it("retains the later match's highlight on words shared by overlapping hits", async () => {
  const words = ["yes", "yes", "yes", "now"].map((text, i) => ({ text, start: i, end: i + 1 }));
  vi.mocked(api.transcript).mockResolvedValue({ id: "test-transcript", mediaId: source.id,
    segments: [{ id: "s", start: 0, end: 4, text: "yes yes yes now", words }] });
  await mount();
  const highlights = () => [0, 1, 2, 3].map(i => at(i).getAttribute("data-match"));
  await search("yes yes");
  expect(highlights()).toEqual(["current", "", "", null]);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.click());
  expect(highlights()).toEqual(["", "current", "current", null]);
  await search("now");
  expect(highlights()).toEqual([null, null, null, "current"]);
});

it("gives a selection inside one second its tenths, so its two ends don't read as the same time", async () => {
  // Words of 0.4 s: a word, or two short ones, often sits inside a single second.
  vi.mocked(api.transcript).mockImplementation(async (_id, q) => {
    const from = q?.from ?? 0;
    return { id: "test-transcript", mediaId: source.id, segments: [{ id: "segment-" + from, start: from, end: from + 60, text: "Spoken words",
      words: Array.from({ length: 150 }, (_, i) => ({ text: "word" + i, start: from + i * 0.4 + 0.2, end: from + i * 0.4 + 0.6 })) }] };
  });
  await mount();
  const selection = () => container.querySelector(".transcript-chosen span")?.textContent;
  await act(async () => at(10).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(selection()).toBe("0:04.2 – 0:04.6");
  // Stretched into the next second, it reads on the clock again, as every position does.
  await act(async () => at(10).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true })));
  expect(selection()).toBe("0:04 – 0:05");
});

it("says how a recording without words stands after the words, plainly, instead of a blank column", async () => {
  // A screen capture with no sound: there is no transcript to have.
  const silent = { ...source, id: "silent", hasAudio: false, transcriptId: undefined };
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={silent} onAsk={() => {}} /></MemoryRouter>));
  expect(container.querySelector(".transcript-missing")).toBeNull();
  expect(api.transcript).not.toHaveBeenCalled();
  const line = () => container.querySelector(".transcript-missing")?.textContent;
  // Still being added.
  const checking = { ...silent, hasAudio: true, status: "ingesting" as const };
  await act(async () => root.render(<MemoryRouter><TranscriptPane key="sound" source={checking} onAsk={() => {}} /></MemoryRouter>));
  expect(line()).toBe(`${source.name}Adding`);
  // Added with no transcript: the column says so after the words, with nothing to press for it.
  const added = { ...silent, hasAudio: true };
  await act(async () => root.render(<MemoryRouter><TranscriptPane key="sound" source={added} onAsk={() => {}} /></MemoryRouter>));
  expect(line()).toBe(`${source.name}No transcript`);
  expect(container.querySelector(".reading-scroll .transcript-missing")).not.toBeNull();
  expect(container.querySelector(".transcript-missing button, .transcript-missing a")).toBeNull();
  expect(container.textContent).not.toContain("No spoken words here.");
  // Being transcribed: how far along it is.
  const running: Task = { ...db.tasks[0]!, id: "transcribing", projectId: PRJ, kind: "transcribe", agent: "api", context: { mediaId: added.id },
    state: "running", instruction: `Transcribe ${added.name}`, progress: { stage: "transcribing", fraction: 0.4 } };
  await act(async () => useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [added], tasks: [running] } }));
  expect(line()).toBe(`${source.name}Transcribing 40%`);
});

it("aims the message box at the words selected in a clip, by the clip and their time, and lets go of the selection", async () => {
  const ui = useUiStore.getState();
  useUiStore.setState({ agentContext: null, composerFocus: 0 });
  const onAsk = vi.fn();
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={source} onAsk={onAsk} /></MemoryRouter>));
  // Nothing is selected, so there is nothing to ask about.
  expect(button("Ask about this")).toBeUndefined();
  await act(async () => at(4).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true })));
  // The column offers no note: the chat holds those.
  expect(button("Note")).toBeUndefined();
  await act(async () => button("Ask about this")!.click());
  expect(onAsk).toHaveBeenCalledTimes(1);
  expect(useUiStore.getState().agentContext).toEqual({ version: project.head, time: 4, end: 6, clipIds: [], mediaId: source.id, label: "“word4 word5”" });
  expect(useUiStore.getState().composerFocus).toBe(1);
  expect(button("Ask about this")).toBeUndefined();
  expect(at(4).classList.contains("bg-hi-dim")).toBe(false);
  // A long passage is named by how it starts.
  await act(async () => at(10).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End", shiftKey: true })));
  await act(async () => button("Ask about this")!.click());
  const asked = useUiStore.getState().agentContext;
  expect(asked).toMatchObject({ time: 10, end: 60, label: "“word10 word11 word12 word13 word14 wo…”" });
  // Clear puts a selection away without asking anything.
  await act(async () => at(2).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await act(async () => button("Clear")!.click());
  expect(button("Ask about this")).toBeUndefined();
  expect(useUiStore.getState().agentContext).toBe(asked);
  expect(onAsk).toHaveBeenCalledTimes(2);
  useUiStore.setState(ui, true);
});

it("asks about words in the edit by the clips they play from", async () => {
  const ui = useUiStore.getState();
  useUiStore.setState({ agentContext: null, composerFocus: 0 });
  // The edit plays the clip from its tenth second: the words' times are the edit's, ten seconds earlier.
  const edited = { ...timelineFromKeepRanges(PRJ, source.id, [{ start: 10, end: 60 }]), version: "after" };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, timeline: edited, project: { ...project, head: edited.version } } });
  const onAsk = vi.fn();
  await act(async () => root.render(<MemoryRouter><TranscriptPane onAsk={onAsk} /></MemoryRouter>));
  expect(at(0).textContent).toBe("word10");
  await act(async () => at(0).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true })));
  expect(button("Note")).toBeUndefined();
  await act(async () => button("Ask about this")!.click());
  const clip = edited.tracks.flatMap(t => t.clips)[0]!;
  expect(useUiStore.getState().agentContext).toEqual({ version: "after", time: 0, end: 2, clipIds: [clip.id], label: "“word10 word11”" });
  expect(onAsk).toHaveBeenCalledTimes(1);
  useUiStore.setState(ui, true);
});

it("labels words asked about in the edit with the version they were read on, while a newer one isn't on screen yet", async () => {
  const ui = useUiStore.getState();
  useUiStore.setState({ agentContext: null, composerFocus: 0 });
  // The head moved on, but its timeline isn't here yet: the words and their times are the older version's.
  const older = { ...timelineFromKeepRanges(PRJ, source.id, [{ start: 10, end: 60 }]), version: "old" };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, timeline: older, project: { ...project, head: "new" } } });
  await act(async () => root.render(<MemoryRouter><TranscriptPane onAsk={() => {}} /></MemoryRouter>));
  expect(at(0).textContent).toBe("word10");
  await act(async () => at(0).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true })));
  await act(async () => button("Ask about this")!.click());
  expect(useUiStore.getState().agentContext).toMatchObject({ version: "old", time: 0, end: 2 });
  useUiStore.setState(ui, true);
});

it("lets Shift+Tab leave the words, and still takes a Tab in from outside, or a press between the words, to a word", async () => {
  await mount();
  const list = container.querySelector<HTMLElement>(".reading-scroll")!;
  const byKeyboard = vi.spyOn(list, "matches").mockImplementation(selector => selector === ":focus-visible");
  const outside = document.body.appendChild(document.createElement("button"));
  try {
    // Tab from the control before the transcript lands on the list, which hands the keyboard to a word.
    outside.focus();
    await act(async () => list.focus());
    const word = document.activeElement as HTMLElement;
    expect(word.dataset.w).toBeDefined();
    // Shift+Tab from a word lands on the list too. It stays there, so the next Shift+Tab is out of the transcript:
    // sent back to a word, the keyboard went round between the word and the list for good.
    at(4).focus();
    await act(async () => list.focus());
    expect(document.activeElement).toBe(list);
    // A press on the space between the words, with a word in focus, still goes to a word: the arrows work from there.
    byKeyboard.mockReturnValue(false);
    at(4).focus();
    await act(async () => list.focus());
    expect((document.activeElement as HTMLElement).dataset.w).toBe(word.dataset.w);
  } finally {
    outside.remove();
  }
});

it("leaves alone an arrow the page has already taken, and moves between words on one it hasn't", async () => {
  await mount();
  const down = () => act(async () => { at(4).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" })); });
  at(4).focus();
  // The page steps edits with ↑ and ↓ from a listener that runs first and prevents the key's default.
  const page = (e: KeyboardEvent) => { if (e.key === "ArrowDown") e.preventDefault(); };
  window.addEventListener("keydown", page, true);
  try {
    await down();
    expect(document.activeElement).toBe(at(4));
  } finally {
    window.removeEventListener("keydown", page, true);
  }
  await down();
  expect(document.activeElement).toBe(at(5));
});

it("ignores right-click when starting drag selection on words", async () => {
  await mount();
  await act(async () => {
    at(2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    at(5).dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  expect(button("Ask about this")).toBeUndefined();
});

it("omits speaker labels when only one identified speaker exists and flows sparse utterances with inline pause markers", async () => {
  const longer = { ...source, duration: 200 };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [longer] } });
  vi.mocked(api.transcript).mockResolvedValue({
    id: "test-transcript",
    mediaId: longer.id,
    segments: [
      { id: "s1", start: 5, end: 6, text: "Thank", words: [{ text: "Thank", start: 5, end: 6 }] },
      { id: "s2", start: 21, end: 22, text: "you.", words: [{ text: "you.", start: 21, end: 22 }] },
      { id: "s3", start: 150, end: 152, text: "Welcome everyone.", words: [
        { text: "Welcome", start: 150, end: 151, speaker: "Speaker 1" },
        { text: "everyone.", start: 151, end: 152, speaker: "Speaker 1" },
      ] },
    ],
  });
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={longer} onAsk={() => {}} /></MemoryRouter>));
  expect(container.querySelectorAll(".reading-speaker")).toHaveLength(0);
  expect(container.textContent).not.toContain("Voice unclear");
  // Short sparse utterances (5s and 21s) flow together in one turn with a quiet inline pause marker instead of 1 word per line.
  expect(container.querySelectorAll(".reading-turn")).toHaveLength(2);
  expect(container.querySelector(".reading-pause")?.getAttribute("data-pause")).toBe("15s");
  expect(container.querySelector(".transcript-gap-break")?.getAttribute("data-gap-label")).toBe("2m 8s silence");
});

it("shows speaker labels only on voice changes or after a long silence, and avoids repeating unclear labels", async () => {
  const longer = { ...source, duration: 200 };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [longer] } });
  vi.mocked(api.transcript).mockResolvedValue({
    id: "test-transcript",
    mediaId: longer.id,
    segments: [
      { id: "s1", start: 0, end: 1, text: "Hi.", words: [{ text: "Hi.", start: 0, end: 1, speaker: "Speaker 1" }] },
      { id: "s2", start: 5, end: 6, text: "Again.", words: [{ text: "Again.", start: 5, end: 6, speaker: "Speaker 1" }] },
      { id: "s3", start: 80, end: 81, text: "Later.", words: [{ text: "Later.", start: 80, end: 81, speaker: "Speaker 1" }] },
      { id: "s4", start: 85, end: 86, text: "Hello.", words: [{ text: "Hello.", start: 85, end: 86, speaker: "Speaker 2" }] },
      { id: "s5", start: 91, end: 92, text: "Hmm.", words: [{ text: "Hmm.", start: 91, end: 92 }] },
      { id: "s6", start: 165, end: 166, text: "Wait.", words: [{ text: "Wait.", start: 165, end: 166 }] },
    ],
  });
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={longer} onAsk={() => {}} /></MemoryRouter>));
  const labels = [...container.querySelectorAll(".reading-turn")].map(turn => turn.querySelector(".reading-speaker")?.textContent?.trim() ?? null);
  // s1+s2 merge into one Speaker 1 turn; s3 starts after a 74s silence and reminds Speaker 1; s4 switches to Speaker 2;
  // s5 switches to Voice unclear; s6 after another long silence does not repeat Voice unclear.
  expect(labels).toEqual(["Speaker 1", "Speaker 1", "Speaker 2", "Voice unclear", null]);
});

it("steps through search matches with next/previous buttons and clears the query", async () => {
  await mount();
  await search("word4");
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 11");
  const next = container.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
  const prev = container.querySelector<HTMLButtonElement>('button[aria-label="Previous match"]')!;
  const clear = container.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
  await act(async () => next.click());
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("2 of 11");
  await act(async () => prev.click());
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 11");
  await act(async () => clear.click());
  expect(container.querySelector(".transcript-search-count")).toBeNull();
  expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("");
});

it("only changes sentence highlights that enter or leave the playhead's window", async () => {
  await mount();
  const set = vi.spyOn(Element.prototype, "setAttribute");
  const remove = vi.spyOn(Element.prototype, "removeAttribute");
  // With no punctuation the first 31 words are lit. Moving one word adds just the next one.
  await act(async () => usePlayerStore.setState({ time: 1.5 }));
  expect(set.mock.calls.filter(([key]) => key === "data-near")).toHaveLength(1);
  expect(remove.mock.calls.filter(([key]) => key === "data-near")).toHaveLength(0);
  expect(at(31).hasAttribute("data-near")).toBe(true);
  expect(at(1).hasAttribute("data-current")).toBe(true);
  await act(async () => usePlayerStore.setState({ time: 59.5 }));
  expect(at(28).hasAttribute("data-near")).toBe(false);
  expect(at(29).hasAttribute("data-near")).toBe(true);
  expect(at(59).hasAttribute("data-near")).toBe(true);
  await act(async () => usePlayerStore.setState({ time: 61 }));
  expect(container.querySelector("[data-near], [data-current]")).toBeNull();
});

it("opens directly at the current word during playback, then follows new words smoothly", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  usePlayerStore.setState({ time: 50.5, playing: true });
  await mount();
  expect(scroll.mock.contexts.at(-1)).toBe(at(50));
  expect(scroll).toHaveBeenLastCalledWith({ block: "center", behavior: "auto" });
  await act(async () => usePlayerStore.setState({ time: 51.5 }));
  expect(scroll).toHaveBeenLastCalledWith({ block: "center", behavior: "smooth" });
});

it("follows the playhead without gliding when motion is reduced, and glides again when it isn't", async () => {
  const matchMedia = window.matchMedia.bind(window);
  let reduced = true;
  vi.spyOn(window, "matchMedia").mockImplementation(query => query === "(prefers-reduced-motion: reduce)"
    ? Object.create(matchMedia(query), { matches: { get: () => reduced } }) : matchMedia(query));
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  await mount();
  await act(async () => usePlayerStore.setState({ time: 12.5, playing: true }));
  expect(scroll.mock.contexts.at(-1)).toBe(at(12));
  expect(scroll).toHaveBeenLastCalledWith({ block: "center", behavior: "auto" });
  reduced = false;
  await act(async () => usePlayerStore.setState({ time: 20.5 }));
  expect(scroll.mock.contexts.at(-1)).toBe(at(20));
  expect(scroll).toHaveBeenLastCalledWith({ block: "center", behavior: "smooth" });
});

it("leaves Enter and Esc to an input method that is composing in the search", async () => {
  await mount();
  await search("word4");
  const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const count = () => container.querySelector(".transcript-search-count")?.textContent;
  const key = (init: KeyboardEventInit) => act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
  const seek = vi.spyOn(player, "seek").mockImplementation(() => {});
  expect(count()).toBe("1 of 11");
  // The Enter that commits a composition (keyCode 229 in WebKit) places no playhead and steps to no match, and its
  // Esc clears nothing.
  await key({ key: "Enter", keyCode: 229 });
  await key({ key: "Enter", isComposing: true });
  expect(seek).not.toHaveBeenCalled();
  expect(count()).toBe("1 of 11");
  await key({ key: "Escape", isComposing: true });
  expect(field.value).toBe("word4");
  // Enter places the playhead on the match in view, then steps on.
  await key({ key: "Enter" });
  expect(seek).toHaveBeenCalledTimes(1);
  await key({ key: "Enter" });
  expect(count()).toBe("2 of 11");
  await key({ key: "Escape" });
  expect(field.value).toBe("");
});

it("wraps to the previous match on the first Shift+Enter after typing", async () => {
  await mount();
  await search("word4");
  const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 11");
  await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })));
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("11 of 11");
  expect(usePlayerStore.getState().time).toBe(49);
});
