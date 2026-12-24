/**
 * Direct saves, optional evidence, safety checks and the editor's Keeps. Rich evidence
 * should still match the original results, including when reads answer out of order.
 */
import "./cutSummaries.testkit.js";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, Task } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, type MediaClip, type Timeline, type Transcript } from "@scarlet/timeline";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";
import { makeState, startMockServer, type MockServer, type RecordedRequest } from "./mock-server.js";

/** A minute of speech: word k from k·0.6 + 0.2 s to k·0.6 + 0.5 s, with room tone between. All on whole frames at 30 fps. */
const words = Array.from({ length: 100 }, (_, k) => ({ text: `w${k}`, start: (18 * k + 6) / 30, end: (18 * k + 15) / 30 }));
const transcript: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 60, text: words.map(w => w.text).join(" "), words }] };

/** Loud wherever a word is, room tone between. */
function spokenWaveform(mediaId: string, from: number, to: number, points: number) {
  const levels = Array.from({ length: points }, (_, i) => {
    const t = from + (i + .5) * (to - from) / points;
    return words.some(w => w.start <= t && t < w.end) ? .2 : .001;
  });
  return { mediaId, from, to, peaks: levels, rms: levels, speechActivity: words.map(w => ({ start: w.start, end: w.end })) };
}

let mock: MockServer;
/** Milliseconds each request to the engine takes, as a busy engine answers. */
let latency: (rec: RecordedRequest) => number = () => 0;
let routes: ((rec: RecordedRequest, res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1]) => boolean) | undefined;

async function connect(ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" }, ...ctx });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  return c;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => await c.callTool({ name, arguments: args }) as CallToolResult;
const reply = (res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1], body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  return true;
};
/** All a result says, as the model reads it: each text in order, and each picture's type and bytes. New clips' random ids are numbered in order. */
const said = (r: CallToolResult) => {
  const ids = new Map<string, string>();
  const plain = (text: string) => text.replace(/clip_[a-z0-9]{12}/g, id => ids.get(id) ?? (ids.set(id, `clip_new${ids.size + 1}`), ids.get(id)!));
  return { isError: !!r.isError, content: r.content.map(c => c.type === "text" ? plain(c.text) : c.type === "image" ? `[image ${c.mimeType} ${c.data}]` : `[${c.type}]`) };
};

/** Each scenario's result, against the file the old code wrote for it. */
const golden = (name: string, value: unknown) => expect(JSON.stringify(value, null, 2) + "\n").toMatchFileSnapshot(`./__snapshots__/save-speed/${name}.json`);

beforeAll(async () => {
  mock = await startMockServer(makeState({ transcripts: { m1: transcript } }));
  mock.state.extra = async (rec, res) => {
    const ms = latency(rec);
    if (ms) await delay(ms);
    return routes?.(rec, res) ?? false;
  };
});
afterAll(() => mock.close());

let pristine: { media: MockServer["state"]["project"]["media"]; head: string | undefined };
beforeEach(() => {
  pristine = { media: mock.state.project.media, head: mock.state.project.head };
  mock.requests.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(console.error).mockRestore();
  mock.state.project.media = pristine.media;
  mock.state.project.head = pristine.head;
  latency = () => 0;
  routes = undefined;
  Object.assign(mock.state, { timeline: null, events: [], changes: [], waveform: makeState().waveform, transcripts: { m1: transcript } });
});

/** The ripple ops that take out the given source ranges of the minute, each in the timeline seconds the ones before it leave. */
function ripples(frames: Array<[number, number]>) {
  let removed = 0;
  return frames.map(([from, to]) => {
    const op = { op: "rippleDelete", start: (from - removed) / 30, end: (to - removed) / 30 };
    removed += to - from;
    return op;
  });
}
/** Twenty cuts, each taking out word 4j+2 from the room tone before it to the room tone after, in frames. */
const twentyCuts = (): Array<[number, number]> => Array.from({ length: 20 }, (_, j) => {
  const w = 4 * j + 2;
  return [18 * (w - 1) + 20, 18 * w + 20];
});

function minute(version: string) {
  const tl = emptyTimeline("prj_test");
  tl.version = version;
  tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 60, 0)];
  return tl;
}

describe("timeline_propose with twenty cuts", () => {
  beforeEach(() => { mock.state.waveform = spokenWaveform; });

  it("saves twenty cuts on quiet with a bounded diff and no picture analysis", async () => {
    mock.state.timeline = minute("twenty");
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { intent: "requested", fromVersion: "twenty", description: "Took out twenty words",
        reason: "Each was a filler.", ops: ripples(twentyCuts()) });
      expect(r.isError, said(r).content.join("\n")).toBeFalsy();
      await golden("twentyCutsSaved", said(r));
      // A save reads one inventory for all cuts. Rechecking each edge must not send a new media request.
      expect(mock.requests.filter(q => q.path.endsWith("/media")).length).toBeLessThan(3);
      expect(mock.requests.filter(q => q.method === "GET" && q.query.get("view") === "project")).toHaveLength(1);
      expect(mock.requests.some(q => q.path.endsWith("/waveform"))).toBe(true);
      expect(mock.requests.some(q => /\/(picture-cuts|timeline-edges|timeline-pictures)$/.test(q.path))).toBe(false);
    } finally { await c.close(); }
  });

  it("refuses twenty cuts with edges inside two words, naming each in order with the same words", async () => {
    mock.state.timeline = minute("twenty-in-words");
    const cuts = twentyCuts();
    // Cut 5 ends inside the word after it; cut 12 starts inside the word before it.
    const w5 = 4 * 5 + 2, w12 = 4 * 12 + 2;
    cuts[5] = [cuts[5]![0], 18 * (w5 + 1) + 10];
    cuts[12] = [18 * (w12 - 1) + 10, cuts[12]![1]];
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { intent: "requested", fromVersion: "twenty-in-words", description: "Took out twenty words",
        reason: "Each was a filler.", ops: ripples(cuts) });
      expect(r.isError).toBe(true);
      const text = said(r).content.join("\n");
      expect(text.indexOf("ops[5] end")).toBeGreaterThan(-1);
      expect(text.indexOf("ops[12] start")).toBeGreaterThan(text.indexOf("ops[5] end"));
      expect(mock.requests.filter(q => q.method === "POST" && q.path === "/projects/prj_test/changes")).toHaveLength(0);
      await golden("twentyCutsRefused", said(r));
    } finally { await c.close(); }
  });

  it("refuses cuts whose edges fall a second apart, where one cut's reading covers the next one's edge", async () => {
    mock.state.timeline = minute("close-cuts");
    // Words 10, 12 and 14 out, close enough that each reading covers the next cut's edges; the last ends inside word 15.
    const cuts: Array<[number, number]> = [[18 * 9 + 20, 18 * 10 + 20], [18 * 11 + 20, 18 * 12 + 20], [18 * 13 + 20, 18 * 15 + 10]];
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { intent: "requested", fromVersion: "close-cuts", description: "Took out three words",
        reason: "Each was a filler.", ops: ripples(cuts) });
      expect(r.isError).toBe(true);
      await golden("closeCutsRefused", said(r));
    } finally { await c.close(); }
  });
});

describe("a save that frames a screen recording and crops the camera inset over it", () => {
  const screen = { id: "scr", kind: "video" as const, name: "screen.mp4", path: "screen.mp4", duration: 120, fps: 30, width: 3840, height: 2160 };
  const inset = { scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 };
  const crop = { x: 0, y: 0, scale: 1, cropLeft: 0.355, cropRight: 0.27, cropTop: 0.096, cropBottom: 0.1 };
  const tighter = { ...inset, cropTop: 0.02, cropBottom: 0.25, cropLeft: 0.2, cropRight: 0.2 };
  // The first clip pushed in on part of the screen, which fills the video; the second cropped to a shape that doesn't.
  const ops = [{ op: "updateClip", clipId: "s0", patch: { transform: { x: 0.1, y: 0.05, scale: 1.5 } } }, { op: "updateClip", clipId: "s1", patch: { transform: crop } },
    { op: "updateClip", clipId: "cam", patch: { transform: tighter } }];
  beforeEach(() => {
    mock.state.project.media = [...mock.state.project.media, screen];
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    tl.tracks[0]!.clips = [makeMediaClip("scr", 0, 10, 0, { id: "s0", volume: 0 }), makeMediaClip("scr", 12, 32, 10, { id: "s1", volume: 0 })];
    tl.tracks.splice(1, 0, { id: "v2", kind: "video", name: "Camera", muted: false, hidden: false,
      clips: [makeMediaClip("m1", 0, 30, 0, { id: "cam", transform: inset as MediaClip["transform"] })] });
    mock.state.timeline = tl as Timeline;
  });

  it("reports the framing, the background, the inset and its pictures on request", async () => {
    routes = (req, res) => req.method === "GET" && req.path === "/projects/prj_test/media/scr/screen-text" && reply(res, { from: 0, to: 1, readSeconds: 1, done: true, spans: [
      { start: 0, end: 30, text: "Pass@1 vs. cost per task", box: [0.3, 0.3, 0.5, 0.32] },
      { start: 0, end: 30, text: "A sentence whose end runs under the inset", box: [0.4, 0.6, 0.76, 0.615] }] });
    const c = await connect({ taskId: "task-framed", task: Task.parse({ id: "task-framed", projectId: "prj_test", kind: "edit", agent: "claude", state: "running",
      instruction: "Frame the chart", createdBy: { type: "human", name: "Editor" } }) });
    try {
      const r = await call(c, "timeline_propose", { includeEvidence: true, intent: "requested", description: "Framed the chart", reason: "The chart is what he talks about.", ops });
      expect(r.isError, said(r).content.join("\n")).toBeFalsy();
      await golden("framedAndInset", said(r));
      await golden("framedAndInsetEvents", mock.state.events.filter(e => e.type === "change").map(e => ({ type: e.type, text: e.text, data: e.data })));
    } finally { await c.close(); }
  });

  it("lists what it was answered without in the same order when every after-save reading fails", async () => {
    // The cuts, the screen's text and motion, and the inset's pictures all fail: each check notes what it went without.
    routes = (req, res) => {
      if (/\/media\/[^/]+\/(picture-cuts|screen-text|screen-motion|frame)$/.test(req.path)) return reply(res, { error: { code: "busy", message: `no ${req.path.split("/").at(-1)} now` } }, 503);
      return false;
    };
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { includeEvidence: true, intent: "requested", description: "Framed the chart", reason: "The chart is what he talks about.", ops });
      expect(r.isError, said(r).content.join("\n")).toBeFalsy();
      await golden("framedAndInsetUnmeasured", said(r));
    } finally { await c.close(); }
  });

  it("saves directly without requesting readings or rendering any pictures", async () => {
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { intent: "requested", description: "Framed the chart", ops,
        timelineEdits: [{ kind: "other", label: "Chart and presenter", range: { start: 0, end: 30 } }] });
      expect(r.isError, said(r).content.join("\n")).toBeFalsy();
      expect(r.content).toHaveLength(1);
      const answer = JSON.parse(said(r).content[0]!);
      expect(answer).toEqual({
        changeId: mock.state.changes[0]!.id, state: "proposed", fromVersion: "cut", toVersion: mock.state.timeline!.version,
        affectedRanges: [{ start: 0, end: 30 }], duration: 30,
        diff: ["Changed transform on s0 at 0.00", "Changed transform on s1 at 10.00", "Changed transform on cam at 0.00"],
      });
      expect(mock.requests.some(q => q.path.endsWith("/show-area"))).toBe(true);
      expect(mock.requests.filter(q => /\/(picture-cuts|screen-text|screen-motion|frame|timeline-edges|timeline-pictures)$/.test(q.path))).toEqual([]);
      const writes = mock.requests.filter(q => q.method === "POST" && q.path.endsWith("/changes"));
      expect(writes).toHaveLength(1);
      expect(writes[0]!.body).toMatchObject({ timelineEdits: [{ label: "Chart and presenter" }] });
      expect(writes[0]!.body).not.toHaveProperty("reason");
      expect(writes[0]!.body).not.toHaveProperty("timelineEdits.0.reason");
    } finally { await c.close(); }
  });
});

/**
 * The same saves with an engine whose answers come back out of order: each check still says what it said in turn,
 * and the reads it waits on overlap.
 */
describe("with an engine that answers out of order", () => {
  /** Requests under way at once, at most, of those `counted` picks. */
  let most = 0;
  function overlapping(ms: (rec: RecordedRequest) => number, counted: (rec: RecordedRequest) => boolean) {
    let now = 0;
    most = 0;
    latency = rec => {
      const wait = ms(rec);
      if (counted(rec)) {
        most = Math.max(most, ++now);
        setTimeout(() => now--, wait);
      }
      return wait;
    };
  }
  const isProjectRead = (q: RecordedRequest) => q.method === "GET" && q.path === "/projects/prj_test" && q.query.get("view") === "project";

  it("refuses twenty cuts in the same words, reading their edges side by side", async () => {
    mock.state.waveform = spokenWaveform;
    mock.state.timeline = minute("twenty-in-words-slow");
    const cuts = twentyCuts();
    const w5 = 4 * 5 + 2, w12 = 4 * 12 + 2;
    cuts[5] = [cuts[5]![0], 18 * (w5 + 1) + 10];
    cuts[12] = [18 * (w12 - 1) + 10, cuts[12]![1]];
    // Later windows answer sooner, so they land before the earlier cuts are checked.
    overlapping(rec => rec.path.endsWith("/waveform") ? Math.max(1, 40 - Number(rec.query.get("from"))) : 0, rec => rec.path.endsWith("/waveform"));
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { intent: "requested", fromVersion: "twenty-in-words-slow", description: "Took out twenty words",
        reason: "Each was a filler.", ops: ripples(cuts) });
      // Word for word what the old code, reading one cut at a time, said (twentyCutsRefused).
      await golden("twentyCutsRefused", said(r));
      expect(most).toBeGreaterThan(5);
    } finally { await c.close(); }
  });

  it("lists what a framing save went without in the same order when the framing's readings answer last", async () => {
    const screen = { id: "scr", kind: "video" as const, name: "screen.mp4", path: "screen.mp4", duration: 120, fps: 30, width: 3840, height: 2160 };
    const inset = { scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 };
    const crop = { x: 0, y: 0, scale: 1, cropLeft: 0.355, cropRight: 0.27, cropTop: 0.096, cropBottom: 0.1 };
    mock.state.project.media = [...mock.state.project.media, screen];
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    tl.tracks[0]!.clips = [makeMediaClip("scr", 0, 10, 0, { id: "s0", volume: 0 }), makeMediaClip("scr", 12, 32, 10, { id: "s1", volume: 0 })];
    tl.tracks.splice(1, 0, { id: "v2", kind: "video", name: "Camera", muted: false, hidden: false,
      clips: [makeMediaClip("m1", 0, 30, 0, { id: "cam", transform: inset as MediaClip["transform"] })] });
    mock.state.timeline = tl as Timeline;
    // The same failures as framedAndInsetUnmeasured, with the framing's motion reading slow and the inset's picture quick.
    routes = (req, res) => /\/media\/[^/]+\/(picture-cuts|screen-text|screen-motion|frame)$/.test(req.path)
      && reply(res, { error: { code: "busy", message: `no ${req.path.split("/").at(-1)} now` } }, 503);
    // (Only the motion read is slowed: the beside read asks for the screen's text and its cuts at once, and says why it
    // went without from whichever fails first, in the old code too.)
    overlapping(rec => /\/screen-motion$/.test(rec.path) ? 120 : 0, () => false);
    mock.state.changes = [];
    const c = await connect();
    try {
      const r = await call(c, "timeline_propose", { includeEvidence: true, intent: "requested", description: "Framed the chart", reason: "The chart is what he talks about.",
        ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { x: 0.1, y: 0.05, scale: 1.5 } } }, { op: "updateClip", clipId: "s1", patch: { transform: crop } },
          { op: "updateClip", clipId: "cam", patch: { transform: { ...inset, cropTop: 0.02, cropBottom: 0.25, cropLeft: 0.2, cropRight: 0.2 } } }] });
      const { content } = said(r);
      const old = JSON.parse(await readFile(new URL("./__snapshots__/save-speed/framedAndInsetUnmeasured.json", import.meta.url), "utf8")) as { content: string[] };
      // The result past its ids, and the line of what it went without, in the old order.
      const plain = (text: string) => text.replace(/"(changeId|toVersion)":"[^"]+"/g, "");
      expect(content.map(plain)).toEqual(old.content.map(plain));
      // The checks after the save use the read of the project made before it: none reads it again (five did).
      const saved = mock.requests.findIndex(q => q.method === "POST" && q.path === "/projects/prj_test/changes");
      expect(saved).toBeGreaterThan(-1);
      expect(mock.requests.slice(saved).filter(isProjectRead)).toEqual([]);
      // The same read now covers audio edges, planning, protection and reporting.
      expect(mock.requests.filter(isProjectRead)).toHaveLength(1);
    } finally { await c.close(); }
  });
});

describe("the editor's Keeps, heard on the next call", () => {
  const hold = { changeId: "chg_round4", spot: 2, label: "Kept the cube solve animation", check: "The cube animates for 2.1 seconds before Matt speaks.",
    at: "2026-11-16T22:25:32Z", place: { version: "v16", range: { start: 830.77, end: 832.83 } } };
  const editTask = (id: string) => Task.parse({ id, projectId: "prj_test", kind: "edit", agent: "claude", state: "running", instruction: "Tighten it",
    createdBy: { type: "human", name: "Editor" } });

  it("ends the call's result with the Keep, once, as before", async () => {
    mock.state.timeline = minute("kept");
    routes = (req, res) => req.method === "GET" && req.path === "/projects/prj_test/kept-edits" && reply(res, { kept: [hold] });
    const c = await connect({ taskId: "task-kept", task: editTask("task-kept") });
    try {
      const first = await call(c, "timeline_at", { time: 1 });
      await golden("keptFirstCall", said(first));
      // Asked again within five seconds, the engine isn't read again; and a Keep already heard isn't said twice.
      const second = await call(c, "timeline_at", { time: 2 });
      expect(said(second).content).toHaveLength(1);
      expect(mock.requests.filter(q => q.path === "/projects/prj_test/kept-edits")).toHaveLength(1);
    } finally { await c.close(); }
  });

  it("asks for the Keeps as the call begins, beside its own work", async () => {
    mock.state.timeline = minute("kept-early");
    routes = (req, res) => req.method === "GET" && req.path === "/projects/prj_test/kept-edits" && reply(res, { kept: [hold] });
    const c = await connect({ taskId: "task-kept-early", task: editTask("task-kept-early") });
    try {
      const r = await call(c, "timeline_at", { time: 1 });
      expect(said(r).content.at(-1)).toContain("Kept the cube solve animation");
      const paths = mock.requests.map(q => q.path);
      expect(paths.indexOf("/projects/prj_test/kept-edits")).toBeLessThan(paths.indexOf("/projects/prj_test/timeline"));
    } finally { await c.close(); }
  });
});

/**
 * How long a save takes when each request to the engine takes 50-200 ms, as on a busy machine. Run with
 * SCARLET_SAVE_BENCH=1; the timings are printed, not asserted.
 */
describe.skipIf(!process.env.SCARLET_SAVE_BENCH)("save timings with a slow engine", () => {
  // The same spread of delays every run: 50-200 ms, drawn from a fixed seed.
  let seed = 7;
  const slow = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return 50 + Math.round(150 * seed / 2 ** 32); };
  const runs = Number(process.env.SCARLET_SAVE_BENCH_RUNS ?? 3);
  beforeEach(() => { mock.requests.length = 0; });
  /** Reads of the whole project since the last run began. */
  const projectReads = () => mock.requests.filter(q => q.method === "GET" && q.path === "/projects/prj_test" && q.query.get("view") === "project").length;

  it("times a twenty-cut ripple save", async () => {
    mock.state.waveform = spokenWaveform;
    const times: number[] = [];
    for (let run = 0; run < runs; run++) {
      seed = 7;
      latency = slow;
      mock.state.timeline = minute(`bench-${run}`);
      const c = await connect();
      mock.requests.length = 0;
      try {
        const began = performance.now();
        const r = await call(c, "timeline_propose", { intent: "requested", fromVersion: `bench-${run}`, description: "Took out twenty words",
          reason: "Each was a filler.", ops: ripples(twentyCuts()) });
        times.push(Math.round(performance.now() - began));
        expect(r.isError).toBeFalsy();
      } finally { await c.close(); }
    }
    console.log(`[bench] twenty-cut ripple save: ${times.join(", ")} ms; ${projectReads()} project reads in the last`);
  }, 600_000);

  it("times a quick read in an edit task, which hears of the editor's Keeps", async () => {
    const times: number[] = [];
    for (let run = 0; run < runs; run++) {
      seed = 7;
      latency = slow;
      mock.state.timeline = minute(`bench-kept-${run}`);
      routes = (req, res) => req.method === "GET" && req.path === "/projects/prj_test/kept-edits" && reply(res, { kept: [] });
      const task = Task.parse({ id: `task-bench-kept-${run}`, projectId: "prj_test", kind: "edit", agent: "claude", state: "running",
        instruction: "Tighten it", createdBy: { type: "human", name: "Editor" } });
      const c = await connect({ taskId: task.id, task });
      try {
        const began = performance.now();
        const r = await call(c, "timeline_at", { time: 1 });
        times.push(Math.round(performance.now() - began));
        expect(r.isError).toBeFalsy();
      } finally { await c.close(); }
    }
    console.log(`[bench] timeline_at in an edit task: ${times.join(", ")} ms`);
  }, 600_000);

  it("times a framing and inset save in a task", async () => {
    const screen = { id: "scr", kind: "video" as const, name: "screen.mp4", path: "screen.mp4", duration: 120, fps: 30, width: 3840, height: 2160 };
    const inset = { scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 };
    mock.state.project.media = [...mock.state.project.media, screen];
    const times: number[] = [];
    for (let run = 0; run < runs; run++) {
      seed = 7;
      latency = slow;
      const tl = emptyTimeline("prj_test");
      tl.version = `bench-framed-${run}`;
      tl.tracks[0]!.clips = [makeMediaClip("scr", 0, 10, 0, { id: "s0", volume: 0 }), makeMediaClip("scr", 12, 32, 10, { id: "s1", volume: 0 })];
      tl.tracks.splice(1, 0, { id: "v2", kind: "video", name: "Camera", muted: false, hidden: false,
        clips: [makeMediaClip("m1", 0, 30, 0, { id: "cam", transform: inset as MediaClip["transform"] })] });
      mock.state.timeline = tl as Timeline;
      const task = Task.parse({ id: `task-bench-${run}`, projectId: "prj_test", kind: "edit", agent: "claude", state: "running",
        instruction: "Frame the chart", createdBy: { type: "human", name: "Editor" } });
      const c = await connect({ taskId: task.id, task });
      mock.requests.length = 0;
      try {
        const crop = { x: 0, y: 0, scale: 1, cropLeft: 0.355, cropRight: 0.27, cropTop: 0.096, cropBottom: 0.1 };
        const began = performance.now();
        const r = await call(c, "timeline_propose", { intent: "requested", description: "Framed the chart", reason: "The chart is what he talks about.",
          ops: [{ op: "updateClip", clipId: "s0", patch: { transform: crop } }, { op: "updateClip", clipId: "s1", patch: { transform: crop } },
            { op: "updateClip", clipId: "cam", patch: { transform: { ...inset, cropTop: 0.02, cropBottom: 0.25, cropLeft: 0.2, cropRight: 0.2 } } }] });
        times.push(Math.round(performance.now() - began));
        expect(r.isError).toBeFalsy();
      } finally { await c.close(); }
    }
    console.log(`[bench] framing and inset save: ${times.join(", ")} ms; ${projectReads()} project reads in the last`);
  }, 600_000);
});
