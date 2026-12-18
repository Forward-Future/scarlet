// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { applyOps, makeMediaClip, timelineFromKeepRanges, type MediaAsset, type Timeline, type TimeRange } from "@scarlet/timeline";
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

it("reads a finished transcript once, however often the column is mounted again", async () => {
  await mount();
  const read = vi.mocked(api.transcript).mock.calls.length;
  expect(read).toBeGreaterThan(0);
  expect(container.querySelector("[data-w]")!.textContent).toBe("word0");
  // Another version of the video gives the column a new key: it is mounted again, and shows the words it had with nothing to wait for.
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

it("shows, finds and names every word of a line that was saved in two parts under one ID", async () => {
  const part = (start: number, end: number, ...words: Array<[text: string, start: number]>) => ({ id: "line", start, end, text: words.map(w => w[0]).join(" "),
    words: words.map(([text, start]) => ({ text, start, end: start + 0.8 })) });
  // Placing the words has run the two parts into each other.
  vi.mocked(api.transcript).mockResolvedValue({ id: "test-transcript", mediaId: source.id, segments: [
    part(8, 11, ["we", 8], ["read", 9], ["the", 10]), part(10.7, 13, ["whole", 11], ["letter", 12]),
  ] });
  await mount();
  const words = [...container.querySelectorAll("[data-w]")];
  expect(words.map(w => w.textContent)).toEqual(["we", "read", "the", "whole", "letter"]);
  await search("the whole");
  expect(words.map(w => w.getAttribute("data-match"))).toEqual([null, null, "current", "current", null]);
  // The first word of one part isn't the first of the other.
  await act(async () => at(3).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(words.filter(w => w.classList.contains("bg-hi-dim")).map(w => w.textContent)).toEqual(["whole"]);
  const timeline = timelineFromKeepRanges(PRJ, source.id, [{ start: 0, end: duration }]);
  await act(async () => root.render(<EditPassage timeline={timeline} media={[source]} range={{ start: 11, end: 13 }} length="0:02" />));
  expect(container.querySelector(".edit-passage .review-removed")?.textContent).toBe("whole letter");
});

it("shows a line that crosses a minute once, also when its words were placed between the reads of its two pages", async () => {
  const long = { ...source, duration: 1200 };
  // The first read ends at 600 s and the second starts there. Placing the words only ever widens the line.
  vi.mocked(api.transcript).mockImplementation(async (mediaId, q) => {
    const [start, end] = q!.from ? [598.75, 601.1] : [599, 601];
    return { id: long.transcriptId, mediaId, aligning: { through: q!.from! }, segments: [
      { id: "line", start: start!, end: end!, text: "across it", words: [{ text: "across", start: start!, end: 600 }, { text: "it", start: 600, end: end! }] },
    ] };
  });
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={long} onAsk={() => {}} /></MemoryRouter>));
  expect(vi.mocked(api.transcript).mock.calls.map(([, q]) => q?.from)).toEqual([0, 600]);
  expect([...container.querySelectorAll("[data-w]")].map(w => w.textContent)).toEqual(["across", "it"]);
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

it("leaves just the word a drag began on when it comes back to it, and asks about that one alone", async () => {
  const onAsk = vi.fn();
  await act(async () => root.render(<MemoryRouter><TranscriptPane source={source} onAsk={onAsk} /></MemoryRouter>));
  const selected = () => [...container.querySelectorAll(".reading-passage .bg-hi-dim")].map(node => node.textContent);
  const mouse = (i: number, type: string, shiftKey = false) => act(async () => { at(i).dispatchEvent(new MouseEvent(type, { bubbles: true, shiftKey })); });
  await mouse(20, "mousedown");
  // The pointer moving over the pressed word chooses nothing yet.
  await mouse(20, "mouseover");
  expect(selected()).toEqual([]);
  await mouse(21, "mouseover");
  await mouse(20, "mouseover");
  expect(selected()).toEqual(["word20"]);
  // Let go over the word it was pressed on, the browser sends a click too.
  await mouse(20, "mouseup");
  await mouse(20, "click");
  // Shift + press takes the next word in, and the drag back leaves it out again.
  await mouse(21, "mousedown", true);
  expect(selected()).toEqual(["word20", "word21"]);
  await mouse(20, "mouseover", true);
  await mouse(20, "mouseup", true);
  expect(selected()).toEqual(["word20"]);
  await act(async () => button("Ask about this")!.click());
  expect(onAsk).toHaveBeenCalledWith(expect.objectContaining({ time: 20, end: 21, label: "“word20”" }));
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
  expect(indexSearchWords([{ word: { text: "a" } }, { word: { text: "-" } }])("a -")).toEqual([{ start: 0, end: 1 }]);
  await mount();
  await search("word4 -");
  expect(at(4).hasAttribute("data-match")).toBe(true);
  expect(at(5).hasAttribute("data-match")).toBe(false);
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 11");
  // Two words are each underlined, the match being the pair.
  await search("word4 word5");
  expect([at(4), at(5), at(6)].map(w => w.hasAttribute("data-match"))).toEqual([true, true, false]);
});

it("marks a phrase from its first word to its last, with a dash standing alone between them", async () => {
  const words = ["say", "—", "the", "word", "then", "say", "the", "word"].map((text, i) => ({ text, start: i, end: i + 1 }));
  vi.mocked(api.transcript).mockResolvedValue({ id: "test-transcript", mediaId: source.id,
    segments: [{ id: "s", start: 0, end: 8, text: words.map(w => w.text).join(" "), words }] });
  await mount();
  await search("say the word");
  const highlights = () => words.map((_, i) => at(i).getAttribute("data-match"));
  expect(highlights()).toEqual(["current", "current", "current", "current", null, "", "", ""]);
  expect(container.querySelector(".transcript-search-count")?.textContent).toBe("1 of 2");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.click());
  expect(highlights()).toEqual(["", "", "", "", null, "current", "current", "current"]);
  expect(usePlayerStore.getState().time).toBe(5);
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

/**
 * Words one under another, 10 px each, in a list that shows ten of them, or this many to a line: nothing is laid out here,
 * and the column asks where they are. A word brought into view goes to the middle, and the list hears that as a scroll, as
 * it does the editor's.
 */
function layOut(perLine = 1) {
  const list = () => container.querySelector(".reading-scroll")!;
  const line = (word: Element | number) => Math.floor(Number(word instanceof Element ? word.getAttribute("data-w") : word) / perLine);
  const scroll = (to: number) => { list().scrollTop = Math.max(0, to * 10); list().dispatchEvent(new Event("scroll")); };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-w") ? new DOMRect(0, line(this) * 10 - list().scrollTop, 100, 10) : new DOMRect(0, 0, 100, 100);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scroll(line(this) - 5); });
  return {
    /** The first line in view. */
    top: () => list().scrollTop / 10,
    /** The editor scrolls to this word and reads on, for longer than the column waits before it follows the playhead. */
    readFrom: (word: number) => act(async () => { scroll(word / perLine); vi.advanceTimersByTime(3000); }),
  };
}
/** The words of the video, or of this recording. */
const showWords = (recording?: MediaAsset) => act(async () => root.render(<MemoryRouter><TranscriptPane source={recording} onAsk={() => {}} /></MemoryRouter>));
/** Scarlet saves this as the next version of the video. */
const save = (version: string, timeline: Timeline, time = usePlayerStore.getState().time) => act(async () => {
  usePlayerStore.getState().setTime(time);
  const current = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...current, project: { ...project, head: version }, timeline: { ...timeline, version } } });
});
/** Scarlet saves a version of the video that keeps these parts of the recording. */
const saveVersion = (version: string, keep: TimeRange[], time?: number) => save(version, timelineFromKeepRanges(PRJ, source.id, keep), time);
/** Scarlet saves a cut in the video on screen. The footage after it gets a clip of its own. */
const saveCut = (version: string, start: number, end: number) =>
  save(version, applyOps(useProjectStore.getState().current!.timeline!, [{ op: "rippleDelete", start, end }]));

it.each(["the video", "a recording"])("leaves the words of %s where the editor scrolled them while files are being added", async shown => {
  const broll: MediaAsset = { ...source, id: "broll", name: "broll.mp4", transcriptId: undefined };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [source, broll],
    timeline: timelineFromKeepRanges(PRJ, source.id, [{ start: 0, end: duration }]) } });
  function Column() {
    const recording = useProjectStore(s => s.current!.media[0]);
    return <TranscriptPane source={shown === "a recording" ? recording : undefined} onAsk={() => {}} />;
  }
  const { top, readFrom } = layOut();
  await act(async () => root.render(<MemoryRouter><Column /></MemoryRouter>));
  // A file says how far along it is about once a second, whether it is in the video or not.
  const report = (media: MediaAsset, fraction: number) => act(async () => useProjectStore.getState().applyEvent({
    type: "media.updated", projectId: PRJ, media: { ...media, preparation: { stage: "fingerprint", fraction } } }));
  const reports = async () => { await report(broll, 0.2); await report(broll, 0.4); await report(source, 0.6); };
  await readFrom(40);
  await reports();
  expect(top()).toBe(40);
  // With a search, the list went back to the match.
  await search("word4");
  expect(top()).toBe(0);
  await readFrom(40);
  const removed = vi.spyOn(Element.prototype, "removeAttribute");
  await reports();
  expect(top()).toBe(40);
  // The same words aren't worked out and lit again for each report either.
  expect(removed).not.toHaveBeenCalledWith("data-current");
});

it("leaves the words where the editor scrolled them when Scarlet saves an edit, and otherwise keeps the playhead's word in view", async () => {
  const { top, readFrom } = layOut();
  const marked = (mark: string) => container.querySelector(`[${mark}]`)?.textContent;
  await saveVersion("v1", [{ start: 0, end: 60 }], 30.5);
  await act(async () => root.render(<MemoryRouter><TranscriptPane onAsk={() => {}} /></MemoryRouter>));
  expect(top()).toBe(25);
  await readFrom(0);
  await saveVersion("v2", [{ start: 0, end: 60 }]);
  expect(top()).toBe(0);
  // A cut ahead of the playhead puts another word under it.
  await saveVersion("v3", [{ start: 5, end: 60 }]);
  expect([top(), marked("data-current")]).toEqual([0, "word35"]);
  // With a search, the match in hand stays in hand and the list stays too.
  await search("word4");
  expect(top()).toBe(30);
  await readFrom(0);
  await saveVersion("v4", [{ start: 5, end: 60 }]);
  expect([top(), marked('data-match="current"')]).toEqual([0, "word40"]);
  // The playhead brings its word into view again when it moves.
  await act(async () => usePlayerStore.getState().setTime(20.5));
  expect(top()).toBe(15);
  // With that word in view, a save that takes the playhead back with its footage takes the list along.
  await saveVersion("v5", [{ start: 15, end: 60 }], 10.5);
  expect([top(), marked("data-current")]).toEqual([5, "word25"]);
});

it("leaves the words where the editor scrolled them when a save takes out the silence the playhead is in", async () => {
  // The recording opens on five seconds of silence, so with the playhead at its start no word is lit.
  const read = vi.mocked(api.transcript).getMockImplementation()!;
  vi.mocked(api.transcript).mockImplementation(async (...asked) => {
    const t = await read(...asked);
    return { ...t, segments: t.segments.map(s => ({ ...s, words: s.words.filter(w => w.start >= 5) })) };
  });
  const { top, readFrom } = layOut();
  const lit = () => container.querySelector("[data-current]")?.textContent;
  await saveVersion("v1", [{ start: 0, end: 60 }], 0);
  await act(async () => root.render(<MemoryRouter><TranscriptPane onAsk={() => {}} /></MemoryRouter>));
  await readFrom(30);
  expect([top(), lit()]).toEqual([30, undefined]);
  await saveVersion("v2", [{ start: 5, end: 60 }]);
  expect([top(), lit()]).toEqual([30, "word5"]);
});

it("keeps the words being read where they are in the list when a save cuts or puts back footage ahead of them", async () => {
  const { top, readFrom } = layOut();
  const reading = () => [container.querySelectorAll("[data-w]")[Math.ceil(top())]?.textContent, top()];
  await showWords(source);
  await readFrom(39.6);
  expect(reading()).toEqual(["word40", 39.6]);
  // A project's first edit takes the place of its raw footage.
  await saveVersion("v1", [{ start: 2, end: 60 }], 0.5);
  await showWords();
  expect(reading()).toEqual(["word40", 37.6]);
  await saveCut("v2", 5, 15);
  expect(reading()).toEqual(["word40", 27.6]);
  // A cold open repeats some of these words at the start of the video.
  await saveVersion("v3", [{ start: 38, end: 44 }, { start: 2, end: 7 }, { start: 17, end: 60 }]);
  expect(reading()).toEqual(["word40", 33.6]);
  // The words at the top are cut: the first one after them takes their place, until they are put back.
  await saveCut("v4", 32, 37);
  expect(reading()).toEqual(["word43", 31.6]);
  await saveVersion("v5", [{ start: 0, end: 60 }]);
  expect(reading()).toEqual(["word40", 39.6]);
  // With the playhead's word in view the words stay too, and the playhead is on a later one.
  await act(async () => usePlayerStore.getState().setTime(45.5));
  await saveCut("v6", 5, 8);
  expect([...reading(), container.querySelector("[data-current]")?.textContent]).toEqual(["word40", 36.6, "word48"]);
  // The list hears that it was moved, as it hears the editor's scroll. A pick on the timeline still brings its word into view.
  await act(async () => { container.querySelector(".reading-scroll")!.dispatchEvent(new Event("scroll")); });
  await act(async () => usePlayerStore.getState().setTime(20.5));
  expect(top()).toBe(15);
  // At its very top the list stays there, so footage put back at the start shows.
  await readFrom(0);
  await saveCut("v7", 0, 5);
  await saveVersion("v8", [{ start: 0, end: 60 }]);
  expect(reading()).toEqual(["word0", 0]);
  // When the video now ends before them, its last word is there.
  await readFrom(50);
  await saveCut("v9", 45, 60);
  expect(reading()).toEqual(["word44", 44]);
  // Below that word, where files with no words yet are named, the list stays as well.
  await readFrom(46);
  await saveCut("v10", 5, 10);
  expect(top()).toBe(41);
});

it("keeps the same word at the top through many saves, though each sets the lines anew", async () => {
  const { top, readFrom } = layOut(4);
  const topLine = () => [...container.querySelectorAll("[data-w]")].slice(top() * 4, top() * 4 + 4).map(w => w.textContent);
  await saveVersion("v0", [{ start: 0, end: 60 }]);
  await showWords();
  await readFrom(40);
  expect(topLine()).toEqual(["word40", "word41", "word42", "word43"]);
  for (let i = 1; i <= 10; i++) await saveCut(`v${i}`, i, i + 1);
  expect(topLine()).toEqual(["word38", "word39", "word40", "word41"]);
  // With the footage put back, it starts its line again.
  await saveVersion("v11", [{ start: 0, end: 60 }]);
  expect(topLine()).toEqual(["word40", "word41", "word42", "word43"]);
});

/** This word, or the later one where the video plays it twice. */
const wordNode = (text: string) => [...container.querySelectorAll<HTMLElement>("[data-w]")].filter(w => w.textContent === text).at(-1)!;
const send = (text: string, event: Event) => act(async () => { wordNode(text).dispatchEvent(event); });
/** Shift + → on this word. */
const extend = (from: string) => send(from, new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true }));
const lit = () => [...container.querySelectorAll(".bg-hi-dim")].map(w => w.textContent);
/** The chosen words and their time, and whether the keys are on this word. */
const chosen = (keys: string) => [container.querySelector(".transcript-chosen span")?.textContent, ...lit(), document.activeElement === wordNode(keys)];

it("keeps chosen words, the keys and a drag on their words when a save cuts footage ahead of them", async () => {
  await showWords(source);
  await extend("word30");
  expect(chosen("word31")).toEqual(["0:30 – 0:32", "word30", "word31", true]);
  // A project's first edit takes the place of its raw footage.
  await saveVersion("v1", [{ start: 1, end: 60 }]);
  await showWords();
  expect(chosen("word31")).toEqual(["0:29 – 0:31", "word30", "word31", true]);
  await saveCut("v2", 5, 8);
  expect(chosen("word31")).toEqual(["0:26 – 0:28", "word30", "word31", true]);
  // The choice goes on from the word with the keys.
  await extend("word31");
  expect(chosen("word32")).toEqual(["0:26 – 0:29", "word30", "word31", "word32", true]);
  // A cold open repeats the same words at the start of the video. The ones chosen are still the later ones.
  await saveVersion("v3", [{ start: 30, end: 33 }, { start: 1, end: 6 }, { start: 9, end: 60 }]);
  expect(chosen("word32")).toEqual(["0:29 – 0:32", "word30", "word31", "word32", true]);
  // The last of them is cut, with the keys on it: the others stay chosen, and the keys go to the next word, not to the page.
  await saveCut("v4", 31, 33);
  expect(chosen("word34")).toEqual(["0:29 – 0:31", "word30", "word31", true]);
  // With the others cut too, nothing is chosen. The cold open still plays the same words, but they weren't the ones.
  await saveCut("v5", 29, 31);
  expect(chosen("word34")).toEqual([undefined, true]);
  // A drag goes on from the word it began on, and a field typed in meanwhile keeps the keys.
  await send("word50", new MouseEvent("mousedown", { bubbles: true }));
  const field = document.body.appendChild(document.createElement("input"));
  field.focus();
  await saveCut("v6", 5, 8);
  await send("word52", new MouseEvent("mouseover", { bubbles: true }));
  expect([lit(), document.activeElement === field]).toEqual([["word50", "word51", "word52"], true]);
  field.remove();
  // Nor does it go on from the same word in a cold open made meanwhile, once its own is cut.
  await send("word50", new MouseEvent("mousedown", { bubbles: true }));
  await saveVersion("v7", [{ start: 49, end: 52 }, { start: 1, end: 60 }]);
  await saveVersion("v8", [{ start: 49, end: 52 }, { start: 1, end: 49 }, { start: 52, end: 60 }]);
  await send("word55", new MouseEvent("mouseover", { bubbles: true }));
  expect(lit()).toEqual([]);
});

it("takes the words being read, the chosen ones and the keys along when a save moves them in the video", async () => {
  const { top, readFrom } = layOut();
  await saveVersion("v1", [{ start: 0, end: 60 }]);
  await showWords();
  await readFrom(42);
  await extend("word44");
  expect([top(), ...chosen("word45")]).toEqual([42, "0:44 – 0:46", "word44", "word45", true]);
  // The ten seconds they are in open the video.
  const moved = [{ start: 40, end: 50 }, { start: 0, end: 40 }, { start: 50, end: 60 }];
  await saveVersion("v2", moved);
  expect([top(), ...chosen("word45")]).toEqual([2, "0:04 – 0:06", "word44", "word45", true]);
  await saveVersion("v3", [{ start: 0, end: 60 }]);
  expect([top(), ...chosen("word45")]).toEqual([42, "0:44 – 0:46", "word44", "word45", true]);
  // When only some of the chosen words are moved, the others stay chosen, and not everything in between.
  await act(async () => container.querySelector<HTMLElement>(".transcript-clear-btn")!.click());
  await extend("word39");
  await saveVersion("v4", moved);
  expect(chosen("word40")).toEqual(["0:49 – 0:50", "word39", true]);
});

it("goes to the playhead when a save leaves none of the words that were there", async () => {
  const other: MediaAsset = { ...source, id: "other", transcriptId: "other-transcript" };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, media: [source, other] } });
  const read = vi.mocked(api.transcript).getMockImplementation()!;
  vi.mocked(api.transcript).mockImplementation(async (id, asked) => {
    const t = await read(id, asked);
    return { ...t, mediaId: id, segments: t.segments.map(s => ({ ...s, id: id + s.id })) };
  });
  const { top, readFrom } = layOut();
  await save("v1", timelineFromKeepRanges(PRJ, other.id, [{ start: 0, end: 60 }]), 30.5);
  await showWords();
  await showWords(source);
  await readFrom(45);
  // The video is made from the other recording. Its words were read before, so they take the place of these at once.
  await showWords();
  expect(top()).toBe(25);
});

it("goes to the playhead once footage that is transcribed again has its new words", async () => {
  const { top, readFrom } = layOut();
  await saveVersion("v1", [{ start: 0, end: 60 }], 30.5);
  await act(async () => root.render(<MemoryRouter><TranscriptPane onAsk={() => {}} /></MemoryRouter>));
  await readFrom(45);
  const read = vi.mocked(api.transcript).getMockImplementation()!;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(api.transcript).mockImplementation(async (...asked) => { await finished; return read(...asked); });
  await act(async () => useProjectStore.getState().applyEvent({ type: "media.updated", projectId: PRJ, media: { ...source, transcriptId: "new-transcript" } }));
  // With no words the list is at its top, and hears that as a scroll. The editor didn't go there to read.
  expect(container.querySelector("[data-w]")).toBeNull();
  await readFrom(0);
  await act(async () => finish());
  expect(top()).toBe(25);
});

it("goes to the playhead when a cut opens or closes, wherever the words were scrolled to", async () => {
  const { top, readFrom } = layOut();
  const show = (draft: Timeline | undefined, time: number) => act(async () => {
    usePlayerStore.getState().setTime(time);
    root.render(<MemoryRouter><TranscriptPane draft={draft} onAsk={() => {}} /></MemoryRouter>);
  });
  await saveVersion("after", [{ start: 20, end: 60 }]);
  await show(undefined, 0.5);
  await readFrom(30);
  await show({ ...timelineFromKeepRanges(PRJ, source.id, [{ start: 0, end: 60 }]), version: "before" }, 18.5);
  expect(top()).toBe(13);
  // Straight after, with no wait.
  await show(undefined, 25.5);
  expect(top()).toBe(20);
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
