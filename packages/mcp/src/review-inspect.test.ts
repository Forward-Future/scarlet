import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, type Change, type CutReview, type MediaAsset } from "@scarlet/timeline";
import { inspectDialogueSuggestion } from "./dialogue-review.js";
import { createScarletMcpServer } from "./server.js";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";
import { ReviewInspections } from "./review-prep.js";

let mock: MockServer;
let editor: Client;
const sessions: Client[] = [];
const preparations = vi.spyOn(ReviewInspections.prototype, "prepare");

const original = emptyTimeline("prj_test");
original.version = "v1";
original.tracks[0]!.clips.push(makeMediaClip("m1", 0, 600, 0));
// Short, long enough to show whole automatically, and long enough to need wholePicture.
const removed = [{ start: 10, end: 15 }, { start: 100, end: 130 }, { start: 200, end: 300 }, { start: 400, end: 405 }];
const review: CutReview = { original, proposed: original, firstCut: false,
  cuts: removed.map((r, i) => ({ removed: r, at: r.start, beforeClip: i })) };
const sheets: { from: number; to: number; mode: string }[] = [];
const HELD = "No pause between “nice” and “you”. As placed the join plays “… is nice ‖ you can see the shadows …”. Kept, it plays “… is nice you can see the rough you can see the shadows …”.";
// The suggestion's version, with a join at each cut's position, so every inspection can audit its join.
const proposed = emptyTimeline("prj_test");
proposed.version = "v2";
proposed.tracks[0]!.clips.push(makeMediaClip("m1", 0, 10, 0), makeMediaClip("m1", 15, 105, 10), makeMediaClip("m1", 130, 230, 100),
  makeMediaClip("m1", 300, 500, 200), makeMediaClip("m1", 405, 600, 400));

beforeAll(async () => {
  const state = makeState({ timeline: proposed });
  // The project's copy of the recording matches the 600 s media listing below.
  state.project.media[0]!.duration = 600;
  mock = await startMockServer(state);
  mock.state.extra = (req, res) => {
    let result: unknown;
    if (req.path === "/projects/prj_test/changes/pass") result = { change: { id: "pass", projectId: "prj_test", intent: "suggestion", state: "ready",
      fromVersion: "v1", toVersion: "v2", description: "Review cuts", ranges: removed, renders: [], cutReasons: [{ ...removed[3]!, reason: "Restart", held: HELD }] } };
    else if (req.path === "/projects/prj_test/changes/pass/cut-review") result = { review };
    else if (req.path === "/projects/prj_test/changes/pass/cut-assessments") result = { total: 4, assessed: 1, needsDecision: 3 };
    else if (req.path === "/projects/prj_test/media") result = { media: [{ id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 600, fps: 30, hasAudio: true }] };
    else if (req.path.endsWith("/media/m1/waveform")) {
      const from = Number(req.query.get("from")), to = Number(req.query.get("to"));
      const points = Number(req.query.get("points")) || 1;
      result = { mediaId: "m1", from, to, peaks: Array(points).fill(0.1), rms: Array(points).fill(0.01), speechActivity: [] };
    } else if (req.path === "/projects/prj_test/contact-sheet") {
      const { from, to, mode } = req.body as { from: number; to: number; mode: string };
      sheets.push({ from, to, mode });
      result = { state: "ready", windows: [{ label: "Source", id: "m1", clock: "source", range: { start: from, end: to }, timestamps: [from],
        columns: 3, jpeg: "eA==", ...(mode === "activity" ? { changedFrames: 0 } : {}) }] };
    } else if (req.path === "/projects/prj_test/source-audio") {
      result = { wav: Buffer.from("RIFForig").toString("base64") };
    } else if (req.path === "/projects/prj_test/review-cut") {
      result = { state: "ready", index: 3, total: 4, newEvents: true, windows: [
        { label: "Before", id: "v1", clock: "timeline", range: { start: 398.5, end: 401.5 }, timestamps: [400], columns: 3, jpeg: "eA==", wav: Buffer.from("RIFFbefore").toString("base64") },
        { label: "After", id: "v2", clock: "timeline", range: { start: 398.5, end: 401.5 }, timestamps: [400], columns: 3, jpeg: "eA==", wav: Buffer.from("RIFFafter").toString("base64") },
      ] };
    } else return false;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
    return true;
  };
});

afterAll(async () => {
  preparations.mockRestore();
  await mock.close();
});

afterEach(async () => {
  // Closing stops new lookahead, but inspections already started still use the mock server,
  // the shared sheet log and the test's audio folder. Let all of them finish before cleanup.
  for (const session of sessions.splice(0)) await session.close();
  await Promise.allSettled(preparations.mock.results.map(result => result.value));
  const unfinishedOrFailed = preparations.mock.settledResults.filter(result => result.type !== "fulfilled");
  preparations.mockClear();
  expect(unfinishedOrFailed).toEqual([]);
});

/** Each test reviews the pass in its own agent session. */
beforeEach(async () => {
  sheets.length = 0;
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", taskId: "review-task", taskStartedAt: "2026-04-01T12:00:00.000Z", agent: "codex",
    author: { type: "agent", id: "codex", name: "codex" },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  editor = new Client({ name: "test", version: "0" });
  await editor.connect(b);
  sessions.push(editor);
});

const texts = (r: CallToolResult) => r.content.flatMap(c => c.type === "text" ? [JSON.parse(c.text) as Record<string, unknown>] : []);
const inspect = (args: Record<string, unknown>) => editor.callTool({ name: "dialogue_review_inspect", arguments: { changeId: "pass", ...args } }) as Promise<CallToolResult>;
const save = (index: number) => editor.callTool({ name: "dialogue_review_save", arguments: { changeId: "pass", fromVersion: "v1", toVersion: "v2",
  assessments: [{ index, ...removed[index]!, verdict: "cut", reason: "A clean pause." }] } }) as Promise<CallToolResult>;
const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5)); };

it("inspects several cuts per call, and returns a longer removal's whole picture in one result when the agent looks closer", async () => {
  const result = await inspect({ index: 0, count: 3 });
  expect(result.isError).toBeFalsy();
  const items = texts(result);
  expect(items.filter(t => "firstPass" in t).map(t => t.index)).toEqual([0, 1, 2]);
  const closing = items.filter(t => "complete" in t);
  expect(closing.map(t => t.complete)).toEqual([true, true, true]);
  // A short removal is one activity sheet. Longer ones show an overview and list what a closer look covers.
  expect(closing[0]).toEqual({ complete: true, additionalActivityWindows: [] });
  expect(closing[1]).toMatchObject({ additionalActivityWindows: [{ id: "m1", start: 100, end: 130 }],
    closerLook: "dialogue_review_inspect with index 1 and wholePicture true returns them in one result." });
  expect(sheets.filter(s => s.from >= 98 && s.to <= 132).map(s => s.mode)).toEqual(["uniform"]);

  const whole = await inspect({ index: 2, wholePicture: true });
  const activity = texts(whole).filter(t => "changedFrames" in t);
  expect(activity).toHaveLength(9);
  const covered = sheets.filter(s => s.mode === "activity" && s.from >= 198 && s.to <= 302);
  expect(covered.every(s => s.to - s.from < 12)).toBe(true);
  expect(Math.min(...covered.map(s => s.from))).toBeCloseTo(198.8);
  expect(Math.max(...covered.map(s => s.to))).toBeCloseTo(301.2);
  expect(texts(whole).at(-1)).toEqual({ complete: true, additionalActivityWindows: [] });
  // The recommendation records that this session inspected the cut.
  expect((await save(2)).isError).toBeFalsy();
  const saved = mock.requests.findLast(r => r.path.endsWith("/cut-assessments"));
  expect((saved?.body as { assessments: { inspected: boolean }[] }).assessments[0]!.inspected).toBe(true);
});

it("prepares the following cuts while the agent reads, and hands each over once", async () => {
  await inspect({ index: 0 });
  // Nothing asked for cut 3 yet, but its picture is already on its way.
  await until(() => sheets.some(s => s.from >= 398));
  expect(sheets.some(s => s.from >= 398)).toBe(true);
  const before = sheets.length;
  const result = await inspect({ index: 3 });
  // A held cut carries what Scarlet measured, what its join plays and what keeping it plays; a cut that wasn't held has none.
  expect(texts(result).find(t => "firstPass" in t)).toMatchObject({ index: 3, start: 400, end: 405, firstPass: ["Restart"], held: HELD });
  expect(texts(await inspect({ index: 0 })).find(t => "firstPass" in t)).not.toHaveProperty("held");
  expect(sheets.slice(before).filter(s => s.from >= 398)).toEqual([]);
  // Asking again inspects afresh.
  await inspect({ index: 3 });
  expect(sheets.slice(before).filter(s => s.from >= 398)).toHaveLength(1);
});

it("pages multi-cut dialogue_review_inspect under caps.resultChars and keeps deferred cuts warm", async () => {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", taskId: "review-task", taskStartedAt: "2026-04-01T12:00:00.000Z", agent: "gemini",
    capabilities: { images: true, audio: false, files: false, plan: false, resultChars: 1_200 },
    author: { type: "agent", id: "gemini", name: "gemini" },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const gemini = new Client({ name: "test-gemini", version: "0" });
  await gemini.connect(b);
  sessions.push(gemini);

  const first = await gemini.callTool({ name: "dialogue_review_inspect", arguments: { changeId: "pass", index: 0, count: 4 } }) as CallToolResult;
  expect(first.isError).toBeFalsy();
  const firstItems = texts(first);
  const delivered = firstItems.filter(t => "firstPass" in t).map(t => t.index as number);
  expect(delivered.length).toBeGreaterThanOrEqual(1);
  expect(delivered.length).toBeLessThan(4);
  const cont = firstItems.at(-1) as { returned?: [number, number]; next?: string };
  expect(cont.returned).toEqual([0, delivered.length - 1]);
  expect(cont.next).toContain(`index ${delivered.length}`);

  // A cut deferred to the next call was not delivered yet, so saving it is not marked inspected.
  const deferredIdx = delivered.length;
  await gemini.callTool({ name: "dialogue_review_save", arguments: { changeId: "pass", fromVersion: "v1", toVersion: "v2",
    assessments: [{ index: deferredIdx, ...removed[deferredIdx]!, verdict: "cut", reason: "Clean pause." }] } });
  const savedDeferred = mock.requests.findLast(r => r.path.endsWith("/cut-assessments"));
  expect((savedDeferred?.body as { assessments: { inspected: boolean }[] }).assessments[0]!.inspected).toBe(false);

  // Following the continuation returns the deferred cut from the warm cache without re-decoding its sheet.
  const sheetsBefore = sheets.length;
  const second = await gemini.callTool({ name: "dialogue_review_inspect", arguments: { changeId: "pass", index: deferredIdx, count: 1 } }) as CallToolResult;
  expect(texts(second).filter(t => "firstPass" in t).map(t => t.index)).toEqual([deferredIdx]);
  const deferredStart = removed[deferredIdx]!.start;
  expect(sheets.slice(sheetsBefore).filter(s => s.from >= deferredStart - 3 && s.to <= removed[deferredIdx]!.end + 3)).toEqual([]);
});

it("writes original and rendered-join WAV files by default for audioFiles models, and honors includeAudio: false", async ({ onTestFinished }) => {
  const workDir = mkdtempSync(join(tmpdir(), "scarlet-review-audio-"));
  onTestFinished(() => rmSync(workDir, { recursive: true, force: true }));
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", taskId: "review-task", taskStartedAt: "2026-04-01T12:00:00.000Z", agent: "gemini",
    capabilities: { images: true, audio: false, audioFiles: true, files: true, plan: false },
    workDir,
    author: { type: "agent", id: "gemini", name: "gemini" },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const gemini = new Client({ name: "test-gemini-audio", version: "0" });
  await gemini.connect(b);
  sessions.push(gemini);

  // Omitting includeAudio still writes original and rendered-join WAV files for audioFiles harnesses.
  const res = await gemini.callTool({ name: "dialogue_review_inspect", arguments: { changeId: "pass", index: 3 } }) as CallToolResult;
  expect(res.isError).toBeFalsy();
  const items = texts(res);
  const wavs = items.filter(t => typeof t.listen === "string") as Array<{ listen: string; kind?: string; label?: string; how?: string }>;
  expect(wavs.some(w => w.kind === "original")).toBe(true);
  expect(wavs.some(w => w.label === "After" && /rendered join/i.test(w.how ?? ""))).toBe(true);
  for (const w of wavs) expect(existsSync(w.listen)).toBe(true);
  expect(res.content.some(c => c.type === "audio")).toBe(false);
  expect(items.at(-1)).toMatchObject({ complete: true });

  // Opting out with includeAudio: false skips WAV delivery.
  const silent = await gemini.callTool({ name: "dialogue_review_inspect", arguments: { changeId: "pass", index: 2, includeAudio: false } }) as CallToolResult;
  expect(silent.isError).toBeFalsy();
  expect(texts(silent).some(t => typeof t.listen === "string")).toBe(false);
});

/** The pass read by a model that hears, with cut 3 as staged or moved on a newer version once the video changed. */
async function hearingSession(onTestFinished: (done: () => void) => void, { moved = true, by = "file", sound, render = { state: "queued" } }: {
  moved?: boolean; by?: "file" | "result"; sound: (body: { version: string; from: number; to: number }) => object; render?: object }) {
  const workDir = mkdtempSync(join(tmpdir(), "scarlet-review-moved-"));
  const changed = emptyTimeline("prj_test"), preview = emptyTimeline("prj_test");
  changed.version = "v3";
  changed.tracks[0]!.clips.push(makeMediaClip("m1", 20, 600, 0));
  preview.version = "v4";
  preview.tracks[0]!.clips.push(makeMediaClip("m1", 20, 400, 0), makeMediaClip("m1", 405, 600, 380));
  const change = { id: "pass", projectId: "prj_test", intent: "suggestion", state: "ready", fromVersion: "v1", toVersion: "v2", description: "Review cuts",
    ranges: removed, renders: [], ...(moved && { cutEdits: [{ index: 3, version: "v3", range: { start: 380, end: 385 }, previewVersion: "v4" }] }) };
  const asked: Array<{ version: string; from: number; to: number }> = [];
  const others = mock.state.extra!;
  mock.state.extra = (req, res) => {
    let result: unknown;
    if (req.path === "/projects/prj_test/changes/pass") result = { change };
    else if (req.path === "/projects/prj_test/changes/pass/staged-cuts/3") result = { change: { ...change, id: "pass-moved" } };
    else if (req.path === "/projects/prj_test/timeline" && ["v3", "v4"].includes(req.query.get("version")!)) result = { timeline: req.query.get("version") === "v3" ? changed : preview };
    else if (req.path === "/projects/prj_test/edit-audio") {
      asked.push(req.body as typeof asked[number]);
      result = sound(req.body as typeof asked[number]);
    } else if (req.path === "/projects/prj_test/review-cut") result = sound({ version: "v2", from: 398.5, to: 401.5 });
    // By default a render that never finishes, as while memory is low. Each look at it takes a minute off the wait.
    else if (req.path === "/projects/prj_test/renders/sound") {
      vi.setSystemTime(Date.now() + 60_000);
      result = { render: { id: "sound", ...render } };
    } else return others(req, res);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
    return true;
  };
  onTestFinished(() => {
    mock.state.extra = others;
    rmSync(workDir, { recursive: true, force: true });
  });
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", taskId: "review-task", taskStartedAt: "2026-04-01T12:00:00.000Z", agent: "gemini",
    capabilities: { images: true, audio: by === "result", audioFiles: by === "file", files: true, plan: false },
    workDir,
    author: { type: "agent", id: "gemini", name: "gemini" },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const model = new Client({ name: "test-hearing", version: "0" });
  await model.connect(b);
  sessions.push(model);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await model.callTool({ name, arguments: { changeId: "pass", ...args } }) as CallToolResult;
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result;
  };
  return { asked, call, look: () => call("dialogue_review_inspect", { index: 3, includeAudio: true }), savedAsInspected: async () => {
    await call("dialogue_review_save", { fromVersion: "v1", toVersion: "v2",
      assessments: [{ index: 3, ...(moved ? { start: 380, end: 385 } : removed[3]!), verdict: "cut", reason: "A clean restart." }] });
    const saved = mock.requests.findLast(r => r.path.endsWith("/cut-assessments"));
    return (saved?.body as { assessments: { inspected: boolean }[] }).assessments[0]!.inspected;
  } };
}
const neverReady = (onTestFinished: (done: () => void) => void) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  return ({ version }: { version: string }) => ({ state: "preparing", renderIds: ["sound"], version });
};

it.for(["file", "result"] as const)("gives a model that hears by %s the join of a cut moved on a newer version, as that version plays it", async (by, { onTestFinished }) => {
  const { asked, look, savedAsInspected } = await hearingSession(onTestFinished, { by,
    sound: ({ version, from, to }) => ({ state: "ready", wav: Buffer.from("RIFFmoved").toString("base64"), version, from, to }) });
  const result = await look();
  const items = texts(result), after = items.find(t => t.label === "After");
  expect(after).toMatchObject({ version: "v4", range: { start: 378.5, end: 381.5 } });
  if (by === "file") {
    // Beside the passage it was cut from.
    expect(items.some(t => t.kind === "original")).toBe(true);
    expect(after!.how).toMatch(/rendered join/i);
    expect(readFileSync(after!.listen as string, "utf8")).toBe("RIFFmoved");
  } else {
    const at = result.content.findIndex(c => c.type === "text" && c.text.includes('"label":"After"'));
    expect(result.content[at + 1]).toEqual({ type: "audio", mimeType: "audio/wav", data: Buffer.from("RIFFmoved").toString("base64") });
  }
  expect(asked).toEqual([{ version: "v4", from: 378.5, to: 381.5 }]);
  expect(items.at(-1)).toMatchObject({ complete: true });
  expect(await savedAsInspected()).toBe(true);
});

it.for([
  ["is still being made", { state: "queued" }, "it is still being made"],
  ["couldn't be made", { state: "failed", error: "The recording is missing." }, "Error: The recording is missing."],
] as const)("says when the sound of a moved cut's join %s, and doesn't count the cut as inspected", async ([, render, why], { onTestFinished }) => {
  const { call, look, savedAsInspected } = await hearingSession(onTestFinished, { sound: neverReady(onTestFinished), render });
  const said = (await look()).content.flatMap(c => c.type === "text" ? [c.text] : []);
  expect(said).toContain(`The sound of the moved cut's join isn't ready (${why}). Inspecting this index again retries it.`);
  expect(JSON.parse(said.at(-1)!)).toMatchObject({ complete: false });
  // The rest came back all the same, and its words are read: the cut can still be moved there.
  expect(said.some(t => t.includes('"kind":"original"'))).toBe(true);
  expect(await savedAsInspected()).toBe(false);
  await call("dialogue_revise_cut", { version: "v3", index: 3, start: 380.5, end: 385, reason: "Keeps the breath before it." });
});

it("doesn't count a cut as inspected while the comparison that plays its join is still being made", async ({ onTestFinished }) => {
  const { look, savedAsInspected } = await hearingSession(onTestFinished, { moved: false, sound: neverReady(onTestFinished) });
  const said = (await look()).content.flatMap(c => c.type === "text" ? [c.text] : []);
  expect(said.join("\n")).toContain("Scarlet is preparing the inspection windows.");
  expect(JSON.parse(said.at(-1)!)).toMatchObject({ complete: false });
  expect(await savedAsInspected()).toBe(false);
});

it("notes when a hearing session skips audio with includeAudio false", async ({ onTestFinished }) => {
  const { call } = await hearingSession(onTestFinished, { moved: false, sound: neverReady(onTestFinished) });
  const footer = texts(await call("dialogue_review_inspect", { index: 3, includeAudio: false })).at(-1);
  expect(footer).toMatchObject({ complete: true, audioSkipped: expect.stringContaining("includeAudio was false") });
});

describe("inspectDialogueSuggestion concurrency and ordering", () => {
  const makeFixture = (cutStart: number, cutEnd: number) => {
    const media: MediaAsset[] = [{ id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 400, width: 1920, height: 1080, fps: 30, hasAudio: true }];
    const orig = emptyTimeline("prj_test");
    orig.version = "v1";
    orig.tracks[0]!.clips.push(makeMediaClip("m1", 0, 400, 0));
    const rev: CutReview = { original: orig, proposed: orig, firstCut: false, cuts: [{ removed: { start: cutStart, end: cutEnd }, at: cutStart, beforeClip: 0 }] };
    const change = { id: "chg", projectId: "prj_test", intent: "suggestion", state: "ready", fromVersion: "v1", toVersion: "v2", description: "d", ranges: [{ start: cutStart, end: cutEnd }], renders: [] } as unknown as Change;
    return { media, rev, change };
  };

  it("overlaps audible and visible reads, bounds waveform concurrency, and preserves exact output order", async () => {
    // 10..210 -> padded 8.8..211.2 (202.4 s): 4 waveform chunks, 2 sourceAudio windows, 2 uniform sheets.
    const { media, rev, change } = makeFixture(10, 210);
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>(r => { release = r; });
      return { promise, release };
    };
    let activeTotal = 0, maxTotal = 0;
    let activeWave = 0, maxWave = 0;
    const transcriptGate = gate();
    const waveGates: ReturnType<typeof gate>[] = [];
    const audioGates: ReturnType<typeof gate>[] = [];
    const sheetGates: ReturnType<typeof gate>[] = [];

    const client = {
      transcript: async () => {
        activeTotal++; maxTotal = Math.max(maxTotal, activeTotal);
        await transcriptGate.promise;
        activeTotal--;
        return { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 400, text: "hello", words: [{ text: "hello", start: 10, end: 10.4 }] }] };
      },
      waveform: async (_id: string, from: number, to: number, points: number) => {
        const g = gate();
        waveGates.push(g);
        activeTotal++; maxTotal = Math.max(maxTotal, activeTotal);
        activeWave++; maxWave = Math.max(maxWave, activeWave);
        await g.promise;
        activeWave--; activeTotal--;
        return { mediaId: "m1", from, to, peaks: Array(points).fill(0.2), rms: Array(points).fill(0.1), speechActivity: [] };
      },
      sourceAudio: async (_pid: string, req: { from: number; to: number }) => {
        const g = gate();
        audioGates.push(g);
        activeTotal++; maxTotal = Math.max(maxTotal, activeTotal);
        await g.promise;
        activeTotal--;
        return { wav: Buffer.from(`wav:${req.from.toFixed(1)}`).toString("base64") };
      },
    } as unknown as ScarletClient;
    const delivered: number[] = [];
    const sheet = async (req: { from?: number; to?: number }) => {
      const g = gate();
      sheetGates.push(g);
      activeTotal++; maxTotal = Math.max(maxTotal, activeTotal);
      await g.promise;
      activeTotal--;
      return { state: "ready" as const, windows: [{ label: "Source", id: "m1", clock: "source" as const, range: { start: req.from!, end: req.to! }, timestamps: [req.from!], columns: 3, jpeg: Buffer.from(`jpg:${req.from!.toFixed(1)}`).toString("base64") }] };
    };
    const pending = inspectDialogueSuggestion(client, change, rev, media, 0, {
      audio: true,
      images: true,
      sheet,
      deliverAudio: async (wav, meta) => {
        delivered.push(meta.from);
        return [{ type: "text", text: JSON.stringify({ listen: meta.from, wav }) }];
      },
    });

    // Wait for all initial concurrent requests: 1 transcript + 3 waveforms (4th queued) + 2 sourceAudio + 2 sheets = 8.
    await until(() => activeTotal === 8);
    expect(waveGates).toHaveLength(3);
    expect(audioGates).toHaveLength(2);
    expect(sheetGates).toHaveLength(2);
    expect(maxWave).toBe(3);
    expect(maxTotal).toBe(8);

    // Release in reverse order to verify output stays in exact original order.
    sheetGates[1]!.release();
    sheetGates[0]!.release();
    audioGates[1]!.release();
    audioGates[0]!.release();
    waveGates[2]!.release();
    await until(() => waveGates.length === 4);
    expect(maxWave).toBe(3);
    waveGates[3]!.release();
    waveGates[1]!.release();
    waveGates[0]!.release();
    transcriptGate.release();
    const res = await pending;

    expect(delivered).toEqual([8.8, 207.2]);
    expect(res.receipt).toEqual({ complete: true, picture: [{ id: "m1", start: 10, end: 210 }] });

    const kinds = res.content.map(item => {
      if (item.type === "image") return "image";
      if (item.type === "text") {
        const parsed = JSON.parse(item.text) as Record<string, unknown>;
        if ("firstPass" in parsed) return "cut";
        if ("track" in parsed) return "header";
        if ("words" in parsed) return "words";
        if ("voice" in parsed) return `wave:${(parsed.from as number).toFixed(1)}`;
        if ("listen" in parsed) return `audio:${(parsed.listen as number).toFixed(1)}`;
        if ("source" in parsed) return `sheet:${(parsed.timestamps as number[])[0]!.toFixed(1)}`;
      }
      return "other";
    });
    expect(kinds).toEqual([
      "cut",
      "header",
      "words",
      "wave:8.8",
      "wave:67.8",
      "wave:126.8",
      "wave:185.8",
      "audio:8.8",
      "audio:207.2",
      "sheet:8.8",
      "image",
      "sheet:126.8",
      "image",
    ]);
  });

  it("defers deliverAudio until waveform succeeds and emits the earliest rejection once", async () => {
    // 10..150 -> padded 8.8..151.2: 3 waveform chunks, 2 sourceAudio windows, 2 sheets.
    const { media, rev, change } = makeFixture(10, 150);
    const deliverAudio = vi.fn(async () => [{ type: "text" as const, text: JSON.stringify({ listen: "wav" }) }]);
    const unavailable = vi.fn();
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const client = {
      transcript: async () => { throw new Error("transcript hiccup"); },
      waveform: async (_id: string, from: number, to: number, points: number) => {
        if (from < 20) return { mediaId: "m1", from, to, peaks: Array(points).fill(0.1), rms: Array(points).fill(0.05), speechActivity: [] };
        if (from < 80) { await wait(20); throw new Error("wave 1 failed later"); }
        throw new Error("wave 2 failed first");
      },
      // Resolves immediately before waveform 1 fails; must not trigger deliverAudio.
      sourceAudio: async () => ({ wav: Buffer.from("RIFF").toString("base64") }),
    } as unknown as ScarletClient;
    const sheet = async () => { throw new Error("sheet failed first"); };

    const res = await inspectDialogueSuggestion(client, change, rev, media, 0, {
      audio: true,
      images: true,
      sheet,
      deliverAudio,
      unavailable,
    });

    expect(deliverAudio).not.toHaveBeenCalled();
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(res.receipt).toEqual({ complete: false, picture: [] });
    const parsed = texts(res as unknown as CallToolResult);
    expect(parsed.filter(p => "missing" in p)).toEqual([{ missing: "wave 1 failed later" }]);
    expect(parsed.filter(p => "voice" in p)).toHaveLength(1);
    expect(parsed.some(p => "source" in p)).toBe(false);
  });
});
