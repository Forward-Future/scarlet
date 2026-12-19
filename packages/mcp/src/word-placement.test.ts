/** Clips placed by the transcript word they start on: where the edit plays it, not where a plan said it would. */
import "./cutSummaries.testkit.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, type MediaAsset, type MediaClip, type ProposedOp, type Timeline, type Transcript } from "@scarlet/timeline";
import { createScarletMcpServer } from "./server.js";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";
import { atWordsReport, clipRanges, placeOnWords } from "./word-placement.js";

// Ten words, one a second, each half a second long: "w0" at 0.0, "w1" at 1.0 and so on.
const words = Array.from({ length: 10 }, (_, i) => ({ text: `w${i}`, start: i, end: i + 0.5 }));
const media = [{ id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 10, hasAudio: true }, { id: "card", kind: "graphic", name: "card.mov", path: "card.mov", duration: 3 }] as MediaAsset[];
const talk = (from: number, to: number, at: number, id: string) => makeMediaClip("m1", from, to, at, { id });
const card = (at: number, id = "c1"): MediaClip => makeMediaClip("card", 0, 2, at, { id });

function edit(...clips: MediaClip[]): Timeline {
  const tl = emptyTimeline("prj_test");
  tl.version = "v1";
  tl.tracks[0]!.clips = clips;
  tl.tracks.push({ ...structuredClone(tl.tracks[0]!), id: "v2", name: "Cards", clips: [] });
  return tl;
}
const sources = { words: async (id: string) => id === "m1" ? words : null };
async function place(tl: Timeline, ...steps: unknown[]) {
  const { ops, placed } = await placeOnWords(steps as ProposedOp[], tl, { fps: 30, media, sources });
  return { ops, placed, times: ops.map(o => o.op === "addClip" ? o.clip.timelineIn : o.op === "moveClip" ? o.timelineIn : o.op) };
}

describe("placeOnWords", () => {
  it("starts an added clip where the edit plays the word, and leaves a plain op for the change to keep", async () => {
    // Seconds 1 to 4 are cut, so "w5" plays at 2.0 and not at 5.0.
    const { ops } = await place(edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b")),
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 5 } });
    expect(ops).toEqual([{ op: "addClip", trackId: "v2", clip: card(2) }]);
  });

  it("reads the word on the edit the ops before it leave", async () => {
    const { times } = await place(edit(talk(0, 10, 0, "a")),
      { op: "rippleDelete", start: 1, end: 3 },
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 5 } },
      { op: "rippleDelete", start: 4, end: 5 },
      { op: "addClip", trackId: "v2", clip: card(8, "c2"), atWord: { mediaId: "m1", word: 8 } });
    expect(times).toEqual(["rippleDelete", 3, "rippleDelete", 5]);
  });

  it("reads it after a cut an earlier op puts back", async () => {
    const { ops } = await place(edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b")),
      { op: "restoreCut", at: 1 },
      { op: "addClip", trackId: "v2", clip: card(2), atWord: { mediaId: "m1", word: 5 } });
    expect(ops[1]).toEqual({ op: "addClip", trackId: "v2", clip: card(5) });
  });

  it("moves a clip already in the edit, by the offset asked for and never before the start", async () => {
    const tl = edit(talk(0, 10, 0, "a"));
    tl.tracks.at(-1)!.clips = [card(7)];
    const { ops } = await place(tl,
      { op: "moveClip", clipId: "c1", timelineIn: 7, atWord: { mediaId: "m1", word: 5, offset: -0.2 } },
      { op: "moveClip", clipId: "c1", timelineIn: 7, atWord: { mediaId: "m1", word: 0, offset: -0.2 } });
    expect(ops).toEqual([{ op: "moveClip", clipId: "c1", timelineIn: 4.8 }, { op: "moveClip", clipId: "c1", timelineIn: 0 }]);
  });

  it("moves both ends of a title and its words", async () => {
    const title = { id: "t1", kind: "caption", timelineIn: 6, timelineOut: 8, text: "Hi", words: [{ text: "Hi", start: 6.5, end: 7 }] };
    const { ops } = await place(edit(talk(0, 10, 0, "a")), { op: "addClip", trackId: "cap", clip: title, atWord: { mediaId: "m1", word: 5 } });
    expect(ops[0]).toMatchObject({ clip: { timelineIn: 5, timelineOut: 7, words: [{ text: "Hi", start: 5.5, end: 6 }] } });
  });

  it("takes the play nearest where the clip was expected when a word plays twice", async () => {
    // The opening quotes seconds 5 to 6, and the talk then plays through.
    const twice = edit(talk(5, 6, 0, "hook"), talk(0, 10, 1, "a"));
    const at = async (timelineIn: number, offset?: number) =>
      (await place(twice, { op: "addClip", trackId: "v2", clip: card(timelineIn), atWord: { mediaId: "m1", word: 5, offset } })).times;
    expect(await at(6.2)).toEqual([6]);
    expect(await at(0)).toEqual([0]);
    // Two and a half seconds before the second play is 3.5; before the first there is no such time, so it would start the video.
    expect(await at(2.9, -2.5)).toEqual([3.5]);
  });

  it("reads each recording's words once they are final past the last one named, and refuses numbers from a list that has changed", async () => {
    const asked: Array<number | undefined> = [], checked: number[] = [];
    const steps = [5, 2].map((word, i) => ({ op: "addClip", trackId: "v2", clip: card(word, `c${i}`), atWord: { mediaId: "m1", word } })) as ProposedOp[];
    const read = { words: async (_id: string, through?: number) => { asked.push(through); return words; },
      sameWordsAsRead: (_id: string, _words: unknown, from?: number) => { checked.push(from!); } };
    await placeOnWords(steps, edit(talk(0, 10, 0, "a")), { fps: 30, media, sources: read });
    expect(asked).toEqual([undefined, 7.5]);
    expect(checked).toEqual([5, 2, 5, 2]);
    await expect(placeOnWords(steps, edit(talk(0, 10, 0, "a")), { fps: 30, media, sources: { ...read, sameWordsAsRead: () => { throw new Error("The transcript of m1 changed"); } } }))
      .rejects.toThrow("changed");
  });

  it("lays the edit again from the base only for steps that follow a cut put back", async () => {
    const base = edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b"));
    const { times } = await place(base,
      { op: "restoreCut", at: 1 },
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 5 } },
      { op: "rippleDelete", start: 0, end: 1 },
      { op: "addClip", trackId: "v2", clip: card(7, "c2"), atWord: { mediaId: "m1", word: 8 } });
    expect(times).toEqual(["restoreCut", 5, "rippleDelete", 7]);
  });

  it("names every word that has no time to start on at once", async () => {
    const cut = edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b"));
    await expect(place(cut,
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 2 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c2"), atWord: { mediaId: "m1", word: 5 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c3"), atWord: { mediaId: "m1", word: 40 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c4"), atWord: { mediaId: "card", word: 0 } },
    )).rejects.toThrow(/ops\[0\] “w2” .*isn't heard there.*ops\[2\] m1 has no transcript word #40.*#0–#9.*ops\[3\] card has no transcript/s);
  });

  it("leaves ops without a word as they were, reading nothing", async () => {
    const ops = [{ op: "addClip", trackId: "v2", clip: card(5) }] as ProposedOp[];
    const result = await placeOnWords(ops, edit(talk(0, 10, 0, "a")), { fps: 30, media, sources: { words: () => { throw new Error("read"); } } });
    expect(result).toEqual({ ops, placed: [] });
  });
});

describe("atWordsReport", () => {
  it("gives each clip's time in the finished edit, and where else its word is heard", async () => {
    const placed = [{ clipId: "c1", mediaId: "m1", word: words[5]!, offset: 0 }, { clipId: "gone", mediaId: "m1", word: words[6]!, offset: 0 }];
    const final = edit(talk(5, 6, 0, "hook"), talk(0, 10, 1, "a"));
    final.tracks.at(-1)!.clips = [card(6)];
    expect(atWordsReport(placed, final)).toEqual([{ clipId: "c1", word: "w5", at: 6, alsoAt: [0] }]);
  });
});

describe("clipRanges", () => {
  const final = edit(talk(0, 10, 0, "a"));
  final.tracks.at(-1)!.clips = [card(2, "c1"), card(5, "c2")];
  it("gives an edit that names its clips their span, and leaves a range as it was given", () => {
    expect(clipRanges([{ label: "Cards", clipIds: ["c2", "c1"] }, { label: "Zoom", range: { start: 0, end: 1 } }], final))
      .toEqual([{ label: "Cards", range: { start: 2, end: 7 } }, { label: "Zoom", range: { start: 0, end: 1 } }]);
  });
  it("names every edit with nowhere to be at once", () => {
    expect(() => clipRanges([{ label: "A", clipIds: ["nope"] }, { label: "B" }], final)).toThrow(/timelineEdits\[0\].*nope.*timelineEdits\[1\].*range or clipIds/s);
  });
});

describe("timeline_propose with atWord", () => {
  let mock: MockServer;
  const transcript: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 10, text: words.map(w => w.text).join(" "), words }] };
  beforeAll(async () => { mock = await startMockServer(makeState({ transcripts: { m1: transcript } })); });
  afterAll(() => mock.close());
  beforeEach(() => { mock.state.timeline = edit(talk(0, 1, 0, "a"), talk(4, 5.8, 1, "b")); mock.requests.length = 0; });

  type Call = (name: string, args: Record<string, unknown>) => Promise<{ result: CallToolResult; text: string }>;
  const propose = (args: Record<string, unknown>) => session(call => call("timeline_propose", { intent: "requested", description: "Added a card", reason: "Shows it.", ...args }));
  async function session<T>(use: (call: Call) => Promise<T>): Promise<T> {
    const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
      projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    try {
      return await use(async (name, args) => {
        const result = await client.callTool({ name, arguments: args }) as CallToolResult;
        return { result, text: result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n") };
      });
    } finally { await client.close(); }
  }
  const saved = () => mock.requests.filter(r => r.method === "POST" && r.path === "/projects/prj_test/changes")
    .map(r => r.body as { ops: ProposedOp[]; timelineEdits?: Array<{ range: { start: number; end: number } }> });
  const add = (clip: MediaClip, word: number) => ({ op: "addClip", trackId: "v2", clip, atWord: { mediaId: "m1", word } });
  const row = (start: number, end: number) => ({ kind: "graphic", label: "Card", reason: "Shows it.", range: { start, end } });

  const reported = (text: string) => JSON.parse(text.split("\n").find(l => l.startsWith("atWords: "))!.slice(9));

  it("saves the clip where the word plays, with the edit that names it, and says so", async () => {
    const { range: _, ...named } = row(0, 0);
    const { result, text } = await propose({ ops: [add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 5)], timelineEdits: [{ ...named, clipIds: ["c1"] }, row(0, 1)] });
    expect(result.isError, text).toBeFalsy();
    expect(saved()[0]!.ops).toMatchObject([{ op: "addClip", clip: { id: "c1", timelineIn: 2 } }]);
    expect(saved()[0]!.ops[0]).not.toHaveProperty("atWord");
    expect(saved()[0]!.timelineEdits!.map(e => e.range)).toEqual([{ start: 2, end: 2.5 }, { start: 0, end: 1 }]);
    expect(saved()[0]!.timelineEdits![0]).not.toHaveProperty("clipIds");
    expect(reported(text)).toEqual([{ clipId: "c1", word: "w5", at: 2 }]);
    expect(text).not.toContain("Not used");
  });

  it("reports the time the clip was saved at when a later op moves the edit under it", async () => {
    mock.state.timeline = edit(talk(0, 5.8, 0, "a"));
    const { result, text } = await propose({ ops: [
      { op: "addTrack", track: { id: "v3", kind: "video", name: "Top", clips: [] } },
      add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 5), { op: "rippleInsertGap", at: 0, duration: 1 }] });
    expect(result.isError, text).toBeFalsy();
    expect(reported(text)).toEqual([{ clipId: "c1", word: "w5", at: 6 }]);
  });

  it("refuses word numbers read before the transcript gained words, as a cut by word does", async () => {
    const asked = await session(async call => {
      await call("timeline_transcript", {});
      const more = [{ text: "new", start: 0.6, end: 0.8 }, ...words].sort((a, b) => a.start - b.start);
      mock.state.transcripts = { m1: { ...transcript, createdAt: "2026-12-18T00:00:00.000Z", segments: [{ ...transcript.segments[0]!, text: more.map(w => w.text).join(" "), words: more }] } };
      try { return await call("timeline_propose", { intent: "requested", description: "Added a card", reason: "Shows it.", ops: [add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 5)] }); }
      finally { mock.state.transcripts = { m1: transcript }; }
    });
    expect(asked.result.isError).toBe(true);
    expect(asked.text).toContain("changed since you read it");
    expect(saved()).toEqual([]);
  });

  it("saves nothing when a word isn't in the edit", async () => {
    const { result, text } = await propose({ ops: [add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 2)] });
    expect(result.isError).toBe(true);
    expect(text).toContain("“w2”");
    expect(saved()).toEqual([]);
  });
});
