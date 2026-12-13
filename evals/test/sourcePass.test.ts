import { expect, it } from "vitest";
import { checkCues, trace } from "../src/sourcePass.ts";

const recordings = new Map([["speaker", 9], ["screen", 20]]);
const speech = new Map([["speaker", 9]]);
const saved = { mediaId: "screen", t: 15, area: [1, 2, 60, 90], path: "post.png" };
const cue = { mediaId: "speaker", start: 1, end: 4, kind: "named", claim: "A reply",
  sources: [{ author: "A", file: "post.png", why: "Direct reply" }] };
const events = [{ type: "tool", text: "call_mcp_tool", data: { input: {
  ToolName: "tool_call", Arguments: { name: "media_frame", arguments: saved },
} } }];
const origins = trace(events, recordings);

it("keeps the spoken cue separate from the later screen capture", () => {
  const data = checkCues({ cues: [cue] }, speech, origins);
  expect(data.cues[0]).toMatchObject({ start: 1, end: 4, sources: [{ origin: { t: 15, mediaId: "screen" } }] });
});
it("allows a supported abstention and no-post controls", () => {
  expect(checkCues({ cues: [], offer: "" }, speech, origins).cues).toEqual([]);
  const gap = { ...cue, sources: [], gap: "No original" };
  expect(checkCues({ cues: [gap], offer: "Look for the original?" }, speech, origins).offer).toBeTruthy();
  expect(() => checkCues({ cues: [{ ...gap, gap: "" }] }, speech, origins)).toThrow();
});
it("rejects media substitutions, invalid timing, forged captures and path traversal", () => {
  for (const change of [{ mediaId: "screen" }, { start: 5 }, { end: 10 }, { start: -1 }, { end: NaN },
    { sources: [{ ...cue.sources[0], file: "../post.png" }] }, { sources: [{ ...cue.sources[0], file: "made-up.png" }] }]) {
    expect(() => checkCues({ cues: [{ ...cue, ...change }] }, speech, origins)).toThrow();
  }
  expect(() => checkCues({ cues: [cue] }, speech, new Map())).toThrow();
});
it("audits local-only searches and ignores a capture outside the recording", () => {
  for (const name of ["search_web", "web_image", "web_capture", "web_search", "read_url_content", "web_video", "exec_command", "run_command"]) {
    expect(() => trace([{ type: "tool", text: name }], recordings)).toThrow();
  }
  expect(trace([{ type: "tool", text: "scarlet.media_frame", data: { input: { ...saved, t: 21 } } }], recordings).size).toBe(0);
});

it("preserves an explicit reply link in a single cue or a later cue and rejects ungrounded links", () => {
  const frames = trace([...events, { type: "tool", text: "media_frame",
    data: { input: { ...saved, t: 16, path: "answer.png" } } }], recordings);
  const reply = { author: "B", file: "answer.png", why: "Reply to A", parentFile: "post.png" };
  const answer = { ...cue, start: 4, end: 8, sources: [reply] };
  expect(checkCues({ cues: [cue, answer] }, speech, frames).cues[1]?.sources[0]?.parentFile).toBe("post.png");
  expect(checkCues({ cues: [{ ...cue, sources: [...cue.sources, reply] }] }, speech, frames)
    .cues[0]?.sources[1]?.parentFile).toBe("post.png");
  for (const parentFile of ["answer.png", "unseen.png", "../post.png", ""]) {
    expect(() => checkCues({ cues: [cue, { ...answer, sources: [{ ...reply, parentFile }] }] }, speech, frames)).toThrow();
  }
  expect(() => checkCues({ cues: [answer, cue] }, speech, frames)).toThrow();
});

it("rejects conflicting capture attempts instead of attaching the last attempted source", () => {
  const calls: string[] = [];
  expect(trace([...events, ...events], recordings, calls).size).toBe(1);
  expect(calls).toEqual(["media_frame", "media_frame"]);
  expect(() => trace([...events, { type: "tool", text: "media_frame", data: {
    input: { ...saved, t: 10 },
  } }], recordings)).toThrow(/Ambiguous/);
});
