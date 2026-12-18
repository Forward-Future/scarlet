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
import { placeOnWords } from "./word-placement.js";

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
const place = (tl: Timeline, ...ops: unknown[]) =>
  placeOnWords(ops as ProposedOp[], tl, { fps: 30, media, wordsOf: async id => id === "m1" ? words : null });

describe("placeOnWords", () => {
  it("starts an added clip where the edit plays the word, and leaves a plain op for the change to keep", async () => {
    // Seconds 1 to 4 are cut, so "w5" plays at 2.0 and not at 5.0.
    const { ops, placed } = await place(edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b")),
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 5 } });
    expect(ops).toEqual([{ op: "addClip", trackId: "v2", clip: card(2) }]);
    expect(placed).toEqual([{ clipId: "c1", word: "w5", at: 2, movedBy: -3 }]);
  });

  it("reads the word on the edit the ops before it leave", async () => {
    const { ops } = await place(edit(talk(0, 10, 0, "a")),
      { op: "rippleDelete", start: 1, end: 3 },
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 5 } },
      { op: "rippleDelete", start: 4, end: 5 },
      { op: "addClip", trackId: "v2", clip: card(8, "c2"), atWord: { mediaId: "m1", word: 8 } });
    expect(ops.map(o => o.op === "addClip" ? o.clip.timelineIn : o.op)).toEqual(["rippleDelete", 3, "rippleDelete", 5]);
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
    const { ops, placed } = await place(tl,
      { op: "moveClip", clipId: "c1", timelineIn: 7, atWord: { mediaId: "m1", word: 5, offset: -0.2 } },
      { op: "moveClip", clipId: "c1", timelineIn: 7, atWord: { mediaId: "m1", word: 0, offset: -0.2 } });
    expect(ops).toEqual([{ op: "moveClip", clipId: "c1", timelineIn: 4.8 }, { op: "moveClip", clipId: "c1", timelineIn: 0 }]);
    expect(placed.map(p => p.at)).toEqual([4.8, 0]);
  });

  it("moves both ends of a title and its words", async () => {
    const title = { id: "t1", kind: "caption", timelineIn: 6, timelineOut: 8, text: "Hi", words: [{ text: "Hi", start: 6.5, end: 7 }] };
    const { ops } = await place(edit(talk(0, 10, 0, "a")), { op: "addClip", trackId: "cap", clip: title, atWord: { mediaId: "m1", word: 5 } });
    expect(ops[0]).toMatchObject({ clip: { timelineIn: 5, timelineOut: 7, words: [{ text: "Hi", start: 5.5, end: 6 }] } });
  });

  it("takes the play nearest where the clip was expected when a word plays twice, and says where else it plays", async () => {
    // The opening quotes seconds 5 to 6, and the talk then plays through.
    const twice = edit(talk(5, 6, 0, "hook"), talk(0, 10, 1, "a"));
    const late = await place(twice, { op: "addClip", trackId: "v2", clip: card(6.2), atWord: { mediaId: "m1", word: 5 } });
    expect(late.placed).toEqual([{ clipId: "c1", word: "w5", at: 6, movedBy: -0.2, alsoAt: [0] }]);
    const early = await place(twice, { op: "addClip", trackId: "v2", clip: card(0), atWord: { mediaId: "m1", word: 5 } });
    expect(early.placed).toEqual([{ clipId: "c1", word: "w5", at: 0, alsoAt: [6] }]);
  });

  it("names every word that has no time to start on at once", async () => {
    const cut = edit(talk(0, 1, 0, "a"), talk(4, 10, 1, "b"));
    await expect(place(cut,
      { op: "addClip", trackId: "v2", clip: card(5), atWord: { mediaId: "m1", word: 2 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c2"), atWord: { mediaId: "m1", word: 5 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c3"), atWord: { mediaId: "m1", word: 40 } },
      { op: "addClip", trackId: "v2", clip: card(5, "c4"), atWord: { mediaId: "card", word: 0 } },
    )).rejects.toThrow(/ops\[0\].*“w2”.*ops\[2\].*#40.*ops\[3\].*card/s);
  });

  it("leaves ops without a word as they were, reading nothing", async () => {
    const ops = [{ op: "addClip", trackId: "v2", clip: card(5) }] as ProposedOp[];
    const result = await placeOnWords(ops, edit(talk(0, 10, 0, "a")), { fps: 30, media, wordsOf: () => { throw new Error("read"); } });
    expect(result).toEqual({ ops, placed: [] });
  });
});

describe("timeline_propose with atWord", () => {
  let mock: MockServer;
  const transcript: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 10, text: words.map(w => w.text).join(" "), words }] };
  beforeAll(async () => { mock = await startMockServer(makeState({ transcripts: { m1: transcript } })); });
  afterAll(() => mock.close());
  beforeEach(() => { mock.state.timeline = edit(talk(0, 1, 0, "a"), talk(4, 5.8, 1, "b")); mock.requests.length = 0; });

  async function propose(args: Record<string, unknown>) {
    const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
      projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    try {
      const result = await client.callTool({ name: "timeline_propose", arguments: { intent: "requested", description: "Added a card", reason: "Shows it.", ...args } }) as CallToolResult;
      return { result, text: result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n") };
    } finally { await client.close(); }
  }
  const saved = () => mock.requests.filter(r => r.method === "POST" && r.path === "/projects/prj_test/changes")
    .map(r => r.body as { ops: ProposedOp[]; timelineEdits?: Array<{ range: { start: number; end: number } }> });
  const add = (clip: MediaClip, word: number) => ({ op: "addClip", trackId: "v2", clip, atWord: { mediaId: "m1", word } });
  const row = (start: number, end: number) => ({ kind: "graphic", label: "Card", reason: "Shows it.", range: { start, end } });

  it("saves the clip and its row in the review where the word plays, and says so", async () => {
    const { result, text } = await propose({ ops: [add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 5)], timelineEdits: [row(5, 5.5), row(0, 1)] });
    expect(result.isError, text).toBeFalsy();
    expect(saved()[0]!.ops).toMatchObject([{ op: "addClip", clip: { id: "c1", timelineIn: 2 } }]);
    expect(saved()[0]!.ops[0]).not.toHaveProperty("atWord");
    expect(saved()[0]!.timelineEdits!.map(e => e.range)).toEqual([{ start: 2, end: 2.5 }, { start: 0, end: 1 }]);
    expect(JSON.parse(text.split("\n").find(l => l.startsWith("atWords: "))!.slice(9))).toEqual([{ clipId: "c1", word: "w5", at: 2, movedBy: -3 }]);
    expect(text).not.toContain("Not used");
  });

  it("saves nothing when a word isn't in the edit", async () => {
    const { result, text } = await propose({ ops: [add(makeMediaClip("m2", 0, 0.5, 5, { id: "c1", volume: 0 }), 2)] });
    expect(result.isError).toBe(true);
    expect(text).toContain("“w2”");
    expect(saved()).toEqual([]);
  });
});
