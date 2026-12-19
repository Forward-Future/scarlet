import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { MediaClip, Timeline } from "../../packages/timeline/src/index.ts";
import { checkSentences, flashes, layoutRuns, pictureCard, pictureFactors, pictureMarkdown, scoreTimeline } from "../src/pictureScorecard.ts";
import { type Box, checkLabel, exampleOrder, keptWords, screensOf, screensShown, sentences, servePage, type TalkedFile } from "../src/talkedAbout.ts";

type Transform = { x?: number; y?: number; scale?: number; cropLeft?: number; cropRight?: number; cropTop?: number; cropBottom?: number };
function clip(id: string, mediaId: string, timelineIn: number, sourceIn: number, sourceOut: number, transform?: Transform): MediaClip {
  return { id, kind: "media", mediaId, timelineIn, sourceIn, sourceOut, speed: 1, opacity: 1, volume: 1, audioFadeIn: 0, audioFadeOut: 0,
    videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true, ...(transform && { transform }) } as MediaClip;
}

const BOTTOM_RIGHT = { x: 0.33, y: 0.33, scale: 0.3 }, TOP_LEFT = { x: -0.33, y: -0.33, scale: 0.3 };
/**
 * A cut of a presenter (`cam`) and a screen recording (`screen`) in stretches of one layout each, the screen running
 * 2 s behind the camera. The camera track sits over the screen track, as Scarlet builds it.
 */
function cut(stretches: Array<[layout: "camera" | "inset" | "screen", seconds: number, look?: Transform]>, screenLook?: Transform): Timeline {
  const camera: MediaClip[] = [], screen: MediaClip[] = [];
  let at = 0;
  stretches.forEach(([layout, seconds, look], i) => {
    if (layout !== "camera") screen.push(clip(`s${i}`, "screen", at, at - 2 < 0 ? 0 : at - 2, at - 2 + seconds, screenLook));
    if (layout !== "screen") camera.push(clip(`c${i}`, "cam", at, at, at + seconds, layout === "inset" ? look ?? BOTTOM_RIGHT : undefined));
    at += seconds;
  });
  return { version: "v", parent: null, projectId: "prj", name: "Main", markers: [], background: "#000000", tracks: [
    { id: "screen", kind: "video", name: "Screen", muted: false, hidden: false, clips: screen },
    { id: "cam", kind: "video", name: "Camera", muted: false, hidden: false, clips: camera },
    { id: "voice", kind: "audio", name: "Voice", muted: false, hidden: false, clips: [clip("v", "cam", 0, 0, at)] },
  ] } as unknown as Timeline;
}

/** Two sentences marked: the first about the bottom right of the screen, the second about its top left. */
const marks: TalkedFile = { schema: 1, project: "prj", camera: "cam", screen: "screen", offset: -2, labels: [
  { from: 22, to: 26, text: "Here is the score in the corner.", boxes: [{ left: 0.7, top: 0.7, right: 0.95, bottom: 0.95 }], at: "" },
  { from: 32, to: 36, text: "And the title up top.", boxes: [{ left: 0.05, top: 0.05, right: 0.4, bottom: 0.2 }], at: "" },
  { from: 50, to: 52, text: "Thanks for watching.", boxes: [], none: true, at: "" },
] };

describe("the picture scorecard", () => {
  it("scores a marked sentence by how much of it the camera leaves in view, and a placement that keeps every mark clear at 100%", () => {
    const inCorner = cut([["camera", 20], ["inset", 20], ["camera", 20]]);
    expect(checkSentences(inCorner, marks).map(s => [s.seen, s.underCamera])).toEqual([[0, 1], [1, 0]]);
    const moved = cut([["camera", 20], ["inset", 10, TOP_LEFT], ["inset", 10, BOTTOM_RIGHT], ["camera", 20]]);
    expect(checkSentences(moved, marks).map(s => s.seen)).toEqual([1, 1]);
    const f = pictureFactors(inCorner, "cam", marks);
    expect(f.clearOfTalk).toEqual({ pct: 50, detail: "on average 50% of the main thing is on screen over 2 marked sentences (the camera hides 50%, zooms and crops cut off 0%); least at 0:22 0%" });
    expect(f.shownWhileTalked.pct).toBe(100);
    // Half the mark under the camera is half a sentence's score.
    const half = cut([["camera", 20], ["inset", 20, { x: 0.33, y: 0.33, scale: 0.3 }], ["camera", 20]]);
    const halfMarks: TalkedFile = { ...marks, labels: [{ ...marks.labels[0]!, boxes: [{ left: 0.58, top: 0.7, right: 0.78, bottom: 0.9 }] }] };
    expect(checkSentences(half, halfMarks)[0]!.seen).toBeCloseTo(0.5, 5);
  });

  it("scores a zoom by how much of a mark it keeps, and counts a sentence said over the camera alone as off picture", () => {
    // A 2× zoom shows the middle half of the screen: a corner of the first mark, none of the second.
    const zoomed = checkSentences(cut([["camera", 20], ["screen", 20], ["camera", 20]], { scale: 2 }), marks);
    expect(zoomed[0]!.seen).toBeCloseTo(0.04, 5);
    expect(zoomed[1]!.seen).toBe(0);
    expect(zoomed[1]!.cutOff).toBe(1);
    const cameraOnly = pictureFactors(cut([["camera", 60]]), "cam", marks);
    expect(cameraOnly.shownWhileTalked).toEqual({ pct: 0, detail: "0 of 2 marked sentences play with the screen on picture (off at 0:22, 0:32)" });
    expect(cameraOnly.clearOfTalk.pct).toBeNull();
  });

  it("lets a zoom cut off the wider view and only reports the camera over it", () => {
    const withWider: TalkedFile = { ...marks, labels: [{ ...marks.labels[0]!, boxes: [
      { left: 0.7, top: 0.7, right: 0.95, bottom: 0.95 }, { left: 0.3, top: 0.3, right: 1, bottom: 1, wider: true }] }] };
    // A zoom that keeps the main thing whole but cuts off most of the wider view.
    const zoomed = cut([["camera", 20], ["screen", 20], ["camera", 20]], { scale: 2, x: -0.5, y: -0.5 });
    expect(checkSentences(zoomed, withWider).map(s => s.seen)).toEqual([1]);
    // The camera at top left is clear of the main thing and sits over the wider view.
    const topLeft = cut([["camera", 20], ["inset", 20, { x: -0.1, y: -0.1, scale: 0.5 }], ["camera", 20]]);
    const [check] = checkSentences(topLeft, withWider);
    expect([check!.seen, check!.widerCovered]).toEqual([1, true]);
    expect(pictureFactors(topLeft, "cam", withWider).clearOfTalk.detail).toMatch(/camera sits over the wider view in 1 \(0:22\), not counted/);
  });

  it("counts a screen shown while you said it mustn't be", () => {
    const backstage: TalkedFile = { ...marks, labels: [{ from: 5, to: 8, text: "Notes up.", boxes: [], hide: true, at: "" }, { from: 25, to: 28, text: "Script.", boxes: [], hide: true, at: "" }] };
    const f = pictureFactors(cut([["camera", 20], ["inset", 20], ["camera", 20]]), "cam", backstage);
    expect(f.keptOff).toEqual({ pct: 50, detail: '1 of 2 sentences marked "don\'t show the screen" keep it off (shown at 0:25)' });
  });

  it("finds a layout flashed between two others", () => {
    const flashing = cut([["camera", 20], ["screen", 1], ["camera", 19], ["inset", 20]]);
    expect(layoutRuns(flashing, "cam").map(r => [r.layout, Math.round(r.seconds)])).toEqual([["camera", 20], ["screen", 1], ["camera", 19], ["inset", 20]]);
    expect(flashes(flashing, "cam").map(f => [f.layout, f.start])).toEqual([["screen", 20]]);
  });

  it("adds a ± once a recording has two cuts", () => {
    const passes = [cut([["camera", 20], ["inset", 20], ["camera", 20]]), cut([["camera", 20], ["inset", 20, TOP_LEFT], ["camera", 20]])]
      .map(tl => ({ caseId: "neon", factors: pictureFactors(tl, "cam", marks) }));
    const card = pictureCard("main", passes);
    expect(card.factors.clearOfTalk?.mean).toBe(55.7); // 50% and 61.4%: the camera at top left hides 77% of the title
    expect(pictureMarkdown([card])).toMatch(/\| Clear of what you talk about \| 55.7% ±\d/);
    // No sentence is marked "don't show the screen", so that factor has no figure.
    expect(card.measured).toBe(3);
    expect(pictureMarkdown([card])).toContain("the mean of the factors below that have a figure: 3 of 4 (a factor read from screen marks has none without them) |");
  });

  // A cut with no screen marks read 100% Overall from its flash shots alone (2026-11-30).
  it("says how many factors the Overall is the mean of", () => {
    const card = pictureCard("crypto cracked", [{ caseId: "crypto", factors: pictureFactors(cut([["camera", 20], ["inset", 20]]), "cam") }]);
    expect(card).toMatchObject({ overall: 100, measured: 1 });
    expect(pictureMarkdown([card])).toContain("that have a figure: 1 of 4 (a factor read from screen marks has none without them)");
  });

  it("finds a flash wherever the presenter's sound plays from, and has no figure when the recording heard is never shown", () => {
    vi.stubEnv("SCARLET_EVAL_DATA", join(tmpdir(), "no-marks-here"));
    try {
      const flashing = cut([["camera", 20], ["screen", 1], ["camera", 19], ["inset", 20]]);
      const [screen, camera, voice] = flashing.tracks as [Timeline["tracks"][number], Timeline["tracks"][number], Timeline["tracks"][number]];
      const silent = (track: typeof screen) => ({ ...track, clips: track.clips.map(c => ({ ...c, volume: 0 })) }) as typeof screen;
      const sound = (id: string, seconds: number) => ({ ...voice, id, clips: [clip(id, id, 0, 0, seconds)] }) as typeof screen;
      const found = (...tracks: typeof flashing.tracks) => scoreTimeline("talk", { ...flashing, tracks }).factors.noFlashes;
      const one = found(silent(screen), silent(camera), voice);
      expect(one.detail).toBe("1 flash shots (10/10 min), first at 0:20");
      // The camera's own sound, in its picture clips, and the same under a music track longer than what the presenter says.
      expect(found(silent(screen), camera)).toEqual(one);
      expect(found(silent(screen), camera, sound("song", 60))).toEqual(one);
      expect(found(silent(screen), silent(camera), { ...sound("screen", 60), muted: true } as typeof screen, voice)).toEqual(one);
      // A screen recording with nothing to hear can keep its volume up.
      expect(found(screen, silent(camera), voice)).toEqual(one);
      // A separate microphone: nothing says which of the recordings on screen the presenter is, unless there is only one.
      expect(found(silent(screen), silent(camera), sound("mic", 60)).pct).toBeNull();
      expect(found(screen, silent(camera), sound("mic", 60)).pct).toBeNull();
      expect(found(silent(camera), sound("mic", 60)).pct).toBe(100);
    } finally { vi.unstubAllEnvs(); }
  });

  it("compares two sides over the recordings both have a figure for", () => {
    const factors = (stretches: Parameters<typeof cut>[0]) => pictureFactors(cut(stretches), "cam", marks);
    const same = factors([["camera", 20], ["inset", 20, TOP_LEFT], ["camera", 20]]);
    // On the second recording main covers half of what is talked about, and the change never shows the screen, so it covers nothing.
    const main = pictureCard("main", [{ caseId: "neon", factors: same }, { caseId: "crypto", factors: factors([["camera", 20], ["inset", 20], ["camera", 20]]) }]);
    const change = pictureCard("change", [{ caseId: "neon", factors: same }, { caseId: "crypto", factors: factors([["camera", 60]]) }]);
    const md = pictureMarkdown([main, change]);
    expect(md).toContain(`| Clear of what you talk about | ${same.clearOfTalk.pct}% | ${same.clearOfTalk.pct}% | same (no ±) |`);
    expect(md).toContain("| Shown while you talk about it | 100% | 50% | -50 (no ±)");
  });
});

/** The page opened on some sentences and the marks made before, and what it has saved since. */
async function opened(said: Array<[from: number, to: number]>, labels: TalkedFile["labels"] = []) {
  const saved: TalkedFile = { ...marks, labels }, saves: TalkedFile[] = [], drive = { gone: false };
  const server = createServer(servePage({
    found: { project: { name: "Episode" }, camera: { file: "cam.mp4", duration: 60 }, screen: { file: "screen.mp4", name: "screen.mp4", width: 1600, height: 900, duration: 60 } },
    offered: said.map(([from, to]) => ({ from, to, text: `from ${from}`, screen: 0 })), order: said.map((_, index) => ({ index, round: 1 })),
    saved, save: () => { if (drive.gone) throw new Error("ENOENT: no such file or directory"); saves.push(structuredClone(saved)); },
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.close(); });
  const { port } = server.address() as AddressInfo;
  const ask = (method: string, path: string, headers: Record<string, string> = {}, body?: object) => new Promise<{ status?: number; text: string }>((resolve, reject) => {
    request({ host: "127.0.0.1", port, method, path, headers }, async res => {
      let text = "";
      for await (const part of res) text += part;
      resolve({ status: res.statusCode, text });
    }).on("error", reject).end(body && JSON.stringify(body));
  });
  return { port, ask, saves, saved, drive };
}

describe("marking what you talk about", () => {
  it("says so when a recording can't be read, and stays open", async () => {
    const { ask } = await opened([[1, 4]]);
    // Neither recording is there, as when their drive is unplugged.
    for (const path of ["/frame.jpg?t=1", "/voice.aac?from=1&to=4"]) expect((await ask("GET", path)).status).toBe(400);
    expect((await ask("GET", "/session")).status).toBe(200);
  });

  it("cuts the words into sentences at a full stop or a pause, folds in scraps, and splits a long run at its longest pause", () => {
    const w = (text: string, start: number, end: number) => ({ text, start, end });
    expect(sentences([w("Hi", 0, 0.3), w("there.", 0.35, 1.2), w("so", 1.3, 1.5), w("this", 2.4, 2.7), w("works", 2.8, 3.6)]).map(s => s.text)).toEqual(["Hi there.", "so this works"]);
    const long = Array.from({ length: 30 }, (_, i) => w("word", i * 0.5, i * 0.5 + 0.45));
    long[14] = w("word", 7, 7.2);
    expect(sentences(long).map(s => s.to - s.from).every(d => d <= 12)).toBe(true);
  });

  it("offers only the words the cut plays, and never runs a sentence across a cut", () => {
    const w = (text: string, start: number, end: number) => ({ text, start, end });
    const said = [w("so", 0, 0.3), w("the", 0.35, 0.5), w("uh", 0.55, 0.7), w("score", 0.75, 1), w("is", 1.05, 1.2), w("61", 1.25, 1.5)];
    // The cut takes out "uh" and runs the clip after it in two pieces with no gap.
    const kept = keptWords(said, [{ sourceIn: 0, sourceOut: 0.52 }, { sourceIn: 0.72, sourceOut: 1.1 }, { sourceIn: 1.1, sourceOut: 2 }]);
    expect(kept.map(k => k.text)).toEqual(["so", "the", "score", "is", "61"]);
    expect(sentences(kept).map(s => s.text)).toEqual(["so the", "score is 61"]);
  });

  it("tells one screen from the next, but not a pointer moving on it", () => {
    const page = new Uint8Array(48 * 27).fill(200), pointer = page.slice(), other = new Uint8Array(48 * 27).fill(40);
    pointer.fill(0, 100, 104);
    expect(screensOf([page, pointer, page, other, other, page])).toEqual([0, 0, 0, 1, 1, 2]);
  });

  it("leaves out a screen the video never shows", () => {
    const video = cut([["camera", 20], ["inset", 20], ["camera", 20]]);
    const said = [{ from: 5, to: 8, text: "my notes", screen: 0 }, { from: 22, to: 26, text: "the score", screen: 1 }, { from: 45, to: 48, text: "the score again", screen: 1 }];
    expect([...screensShown(video, "cam", "screen", said)]).toEqual([1]);
  });

  it("asks about the most different screens first, one a screen, then comes back for more", () => {
    const pic = (v: number) => new Uint8Array(48 * 27).fill(v);
    const said = [0, 0, 0, 0, 1, 2, 2].map((screen, k) => ({ from: k * 30, to: k * 30 + 4 + (k === 2 ? 3 : 0), text: `s${k}`, screen }));
    const pictures = [pic(100), pic(100), pic(100), pic(100), pic(110), pic(250), pic(250)];
    const order = exampleOrder(said, pictures);
    // Screen 0 has the most said over it and its longest sentence leads; then the screen least like it (2), then 1.
    expect(order.map(o => o.index)).toEqual([2, 5, 4, 0, 6, 1, 3]);
    expect(order.map(o => o.round)).toEqual([1, 1, 1, 2, 2, 3, 4]);
  });

  it("keeps a mark inside the picture and refuses boxes with nothing on screen", () => {
    expect(checkLabel({ from: 1, to: 2, text: "x", boxes: [{ left: 0.1, top: 0.1, right: 0.4, bottom: 0.3 }] }).boxes).toHaveLength(1);
    expect(() => checkLabel({ from: 1, to: 2, text: "x", boxes: [{ left: 0.1, top: 0.1, right: 1.4, bottom: 0.3 }] })).toThrow("bad box");
    expect(() => checkLabel({ from: 1, to: 2, text: "x", none: true, boxes: [{ left: 0.1, top: 0.1, right: 0.4, bottom: 0.3 }] })).toThrow();
    expect(() => checkLabel({ from: 1, to: 2, text: "x", hide: true, none: true, boxes: [] })).toThrow();
    expect(checkLabel({ from: 1, to: 2, text: "x", hide: true, boxes: [] })).toMatchObject({ hide: true });
    expect(() => checkLabel({ from: 1, to: 2, text: "x", boxes: [{ left: 0.1, top: 0.1, right: 0.4, bottom: 0.3, wider: true }] })).toThrow("main thing");
    expect(checkLabel({ from: 1, to: 2, text: "x", boxes: [{ left: 0.2, top: 0.2, right: 0.3, bottom: 0.3 }, { left: 0.1, top: 0.1, right: 0.4, bottom: 0.4, wider: true }] }).boxes[1]).toMatchObject({ wider: true });
  });

  it("answers the page it serves and no other page open in the browser", async () => {
    const { port, ask, saves } = await opened([[22, 26]]);
    const mark = { from: 22, to: 26, text: "the score", boxes: [] };
    // A page of another site or port can send a request here, and a site can have its own name lead to this computer.
    const strangers: Array<Record<string, string>> = [{ origin: "https://elsewhere.example" }, { origin: "http://127.0.0.1:1" }, { origin: "null" }, { host: `elsewhere.example:${port}` }];
    for (const headers of strangers) {
      expect((await ask("POST", "/offset", headers, { offset: 12 })).status).toBe(403);
      expect((await ask("POST", "/label", headers, mark)).status).toBe(403);
      expect(await ask("GET", "/session", headers)).toMatchObject({ status: 403, text: expect.not.stringContaining("Episode") });
    }
    expect(saves).toEqual([]);
    for (const [host, answer] of [[`127.0.0.1:${port}`, { none: true }], [`localhost:${port}`, { hide: true }]] as const) {
      expect((await ask("GET", "/", { host })).text).toContain("<title>What you're talking about</title>");
      expect(JSON.parse((await ask("GET", "/session", { host })).text)).toMatchObject({ project: "Episode", offset: -2 });
      expect((await ask("POST", "/label", { host, origin: `http://${host}` }, { ...mark, ...answer })).status).toBe(204);
    }
    expect(saves).toHaveLength(2);
  });

  it("saves a mark sent again after it couldn't be written", async () => {
    const { ask, drive, saves } = await opened([[22, 26]]);
    const mark = { from: 22, to: 26, text: "the score", boxes: [{ left: 0.7, top: 0.7, right: 0.95, bottom: 0.95 }] };
    drive.gone = true;
    // The page says it isn't saved and stays on the sentence, so → sends the same mark again.
    for (const press of ["first", "second"]) expect(await ask("POST", "/label", {}, mark), press).toMatchObject({ status: 400, text: expect.stringContaining("no such file") });
    drive.gone = false;
    expect((await ask("POST", "/label", {}, mark)).status).toBe(204);
    expect(saves.map(s => s.labels)).toEqual([[{ ...mark, at: expect.any(String) }]]);
  });

  describe("a sentence that starts or ends somewhere else than when it was marked", () => {
    const box = (left: number): Box => ({ left, top: 0.1, right: 0.9, bottom: 0.2 });
    const marked = (from: number, to: number, ...lefts: number[]) => ({ from, to, text: "", boxes: lefts.map(box), at: "2026-01-01T00:00:00.000Z" });
    const brief = (labels: TalkedFile["labels"]) => [...labels].sort((a, b) => a.from - b.from).map(l => [l.from, l.to, ...l.boxes.map(b => b.left)]);
    const session = async ({ ask }: Awaited<ReturnType<typeof opened>>) => (JSON.parse((await ask("GET", "/session")).text) as TalkedFile).labels;

    it("keeps its one mark, where it starts now", async () => {
      const page = await opened([[1.8, 4.1], [8, 11.1]], [marked(1, 4.1, 0.7), marked(8, 11.1, 0.3)]);
      expect(brief(await session(page))).toEqual([[1.8, 4.1, 0.7], [8, 11.1, 0.3]]);
      await page.ask("POST", "/label", {}, marked(1.8, 4.1, 0.5));
      expect(brief(page.saves.at(-1)!.labels)).toEqual([[1.8, 4.1, 0.5], [8, 11.1, 0.3]]);
      // Two marks of it, as an earlier version saved: both count, so both show, and both make way for a new one.
      const twice = await opened([[1.8, 4.1]], [marked(1, 4.1, 0.7), marked(1.8, 4.1, 0.6)]);
      expect(brief(await session(twice))).toEqual([[1.8, 4.1, 0.7, 0.6]]);
      await twice.ask("POST", "/label", {}, marked(1.8, 4.1, 0.6));
      expect(brief(twice.saves.at(-1)!.labels)).toEqual([[1.8, 4.1, 0.6]]);
      // One word on its own, which can have no length in a transcript.
      expect(brief(await session(await opened([[5, 5]], [marked(5, 5, 0.7)])))).toEqual([[5, 5, 0.7]]);
    });

    it("keeps it on both halves of a sentence cut in two, until one is marked again", async () => {
      const page = await opened([[1, 2], [3, 4.1]], [marked(1, 4.1, 0.7)]);
      expect(brief(await session(page))).toEqual([[1, 2, 0.7], [3, 4.1, 0.7]]);
      await page.ask("POST", "/label", {}, marked(3, 4.1, 0.5));
      expect(brief(page.saves.at(-1)!.labels)).toEqual([[1, 2, 0.7], [3, 4.1, 0.5]]);
      // An earlier version left the whole sentence's mark counting on the half marked again. Taken off there, it stays on the other.
      const beside = await opened([[1, 2], [3, 4.1]], [marked(1, 4.1, 0.7), marked(3, 4.1, 0.5)]);
      expect(brief(await session(beside))).toEqual([[1, 2, 0.7], [3, 4.1, 0.7, 0.5]]);
      await beside.ask("POST", "/label", {}, marked(3, 4.1, 0.5));
      expect(brief(beside.saves.at(-1)!.labels)).toEqual([[1, 2, 0.7], [3, 4.1, 0.5]]);
    });

    it("shows what both halves were marked with once it plays whole again", async () => {
      const whole = async (...halves: TalkedFile["labels"]) => session(await opened([[1, 5.6]], halves));
      expect(brief(await whole(marked(1, 3, 0.2), marked(3.7, 5.6, 0.7)))).toEqual([[1, 5.6, 0.2, 0.7]]);
      expect(brief(await whole(marked(1, 3, 0.2), marked(3.7, 5.6, 0.2, 0.7)))).toEqual([[1, 5.6, 0.2, 0.7]]);
      const nothing = { ...marked(1, 3), none: true as const }, hidden = { ...marked(1, 3), hide: true as const };
      expect(await whole(nothing, marked(3.7, 5.6, 0.7))).toEqual([{ from: 1, to: 5.6, text: "from 1", boxes: [box(0.7)] }]);
      expect(await whole(hidden, marked(3.7, 5.6, 0.7))).toEqual([{ from: 1, to: 5.6, text: "from 1", boxes: [], hide: true }]);
      const page = await opened([[1, 5.6]], [marked(1, 3, 0.2), marked(3.7, 5.6, 0.7)]);
      await page.ask("POST", "/label", {}, marked(1, 5.6, 0.2, 0.7, 0.4));
      expect(brief(page.saves.at(-1)!.labels)).toEqual([[1, 5.6, 0.2, 0.7, 0.4]]);
    });

    it("leaves every mark as it was made when the page is only stepped through", async () => {
      const cases: Array<[Array<[number, number]>, TalkedFile["labels"]]> = [
        // Its two halves were marked apart, and it plays whole again.
        [[[1, 5.6]], [marked(1, 3, 0.2), marked(3.7, 5.6, 0.7)]],
        // Marked whole, and cut in two since.
        [[[1, 3], [3.7, 5.6]], [marked(1, 5.6, 0.2, 0.7)]],
        // This video cuts the first half of it.
        [[[5.2, 9]], [marked(1, 9, 0.2)]],
        [[[1, 4], [5, 8]], [{ ...marked(0.4, 4), none: true }, { ...marked(5, 9), hide: true }]],
        [[[1.8, 4.1]], [marked(1, 4.1, 0.7), marked(1.8, 4.1, 0.6)]],
      ];
      for (const [offered, labels] of cases) {
        const page = await opened(offered, labels), seen = await session(page);
        expect(seen).toHaveLength(offered.length);
        // → and ← save the mark the page shows.
        for (const mark of seen) expect((await page.ask("POST", "/label", {}, mark)).status).toBe(204);
        expect(page.saved.labels).toEqual(labels);
        expect(page.saves).toEqual([]);
      }
    });
  });
});
