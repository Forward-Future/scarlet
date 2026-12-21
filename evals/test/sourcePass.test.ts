import { expect, it } from "vitest";
import { checkCues, checkReadings, checkViewports, readingBrief, trace, verifiedTrace } from "../src/sourcePass.ts";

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
  for (const name of ["search_web", "web_image", "web_sound", "web_capture", "web_search", "read_url_content", "web_video", "exec_command", "run_command"]) {
    expect(() => trace([{ type: "tool", text: name }], recordings)).toThrow();
  }
  expect(trace([{ type: "tool", text: "scarlet.media_frame", data: { input: { ...saved, t: 21 } } }], recordings).size).toBe(0);
  // A frame's second given as the only one of `times` is the same frame.
  const { t, ...frame } = saved;
  expect(trace([{ type: "tool", text: "media_frame", data: { input: { ...frame, times: [t] } } }], recordings)).toEqual(trace([{ type: "tool", text: "media_frame", data: { input: saved } }], recordings));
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

const readings = { speaker: "speaker", screen: "screen", ranges: [{ start: 1, end: 5 }, { start: 6, end: 8 }] };
const reading = { start: 1, end: 4, claim: "A request", file: "post.png" };

it("anchors a reading to speech while accepting an earlier or later inspected screen frame", () => {
  expect(readingBrief(readings, speech, recordings)).toContain("1–5, 6–8");
  const result = checkReadings({ cues: [{ start: 6, end: 7, claim: "Reply", gap: "Private" }, reading] }, readings, origins);
  expect(result.cues[0]).toMatchObject({ mediaId: "speaker", start: 1, end: 4, kind: "reading",
    sources: [{ origin: { mediaId: "screen", t: 15 } }] });
  expect(result.cues[1]?.sources).toEqual([]);
  expect(() => checkCues(result, speech, origins)).toThrow();
  expect(checkCues(result, speech, origins, true).cues).toEqual(result.cues);
});

it("rejects invalid ranges, frames, overlapping claims and wrong recordings", () => {
  for (const change of [{ screen: "speaker" }, { speaker: "screen" }, { ranges: [] },
    { ranges: [{ start: 1, end: 10 }] }, { ranges: [{ start: 3, end: 5 }, { start: 4, end: 6 }] }]) {
    expect(() => readingBrief({ ...readings, ...change }, speech, recordings)).toThrow();
  }
  for (const change of [{ start: 0 }, { end: 6.5 }, { start: 4 }, { gap: "private" }, { file: "unknown.png" }]) {
    expect(() => checkReadings({ cues: [{ ...reading, ...change }] }, readings, origins)).toThrow();
  }
  expect(() => checkReadings({ cues: [reading, reading] }, readings, origins)).toThrow();
  for (const change of [{ mediaId: "speaker" }, { area: [1, 40, 80, 20] }, { area: [] }]) {
    const wrong = trace([{ type: "tool", text: "media_frame", data: { input: { ...saved, t: 2, ...change } } }], recordings);
    expect(() => checkReadings({ cues: [reading] }, readings, wrong)).toThrow();
  }
});

it("never treats a reading as the parent of a public reply, even across merged passes", () => {
  const first = { ...cue, kind: "reading" };
  const reply = { ...cue, start: 4, end: 6, sources: [{ ...cue.sources[0], file: "reply.png", parentFile: "post.png" }] };
  const frames = trace([...events, { type: "tool", text: "media_frame", data: { input: { ...saved, path: "reply.png" } } }], recordings);
  expect(() => checkCues({ cues: [first, reply] }, speech, frames, true)).toThrow(/parent/);
  expect(() => checkCues({ cues: [first, cue] }, speech, frames, true)).toThrow(/double/);
  expect(() => checkCues({ cues: [cue, first] }, speech, frames, true)).toThrow(/double/);
});

it("preserves an explicit group without manufacturing a reply relationship", () => {
  const second = { file: "another.png", author: "B", why: "Another original" };
  const group = { ...cue, kind: "reaction", group: true, sources: [...cue.sources, second] };
  const files = new Map(origins).set(second.file, { ...origins.get(saved.path)!, t: 14 });
  const read = (row: unknown) => checkCues({ cues: [row] }, speech, files, true).cues[0];
  expect(read(group)).toMatchObject({ group: true, sources: [{ file: saved.path }, { file: second.file }] });
  for (const invalid of [{ ...group, group: "true" }, { ...group, kind: "reading" }, { ...group, sources: [second] },
    { ...group, sources: [second, second] }, { ...group, sources: [...cue.sources, { ...second, parentFile: saved.path }] }]) {
    expect(() => read(invalid)).toThrow();
  }
});

it("honors a request for the whole canvas only for one grounded reading", () => {
  const scope = { speaker: "speaker", screen: "screen", ranges: [{ start: 0, end: 9 }] };
  const one = { start: 2, end: 6, claim: "A question", file: saved.path, fullFrame: true };
  const pass = checkReadings({ cues: [one] }, scope, origins);
  expect(checkCues(pass, speech, origins, true).cues[0]).toMatchObject({ fullFrame: true });
  expect(() => checkReadings({ cues: [{ ...one, fullFrame: "true" }] }, scope, origins)).toThrow();
  expect(() => checkCues({ cues: [{ ...cue, fullFrame: true }] }, speech, origins)).toThrow();
});

it("checks moving crops against the sampled screen clock and the exact saved rectangle", () => {
  const scope = { speaker: "speaker", screen: "screen", viewports: true, ranges: [{ start: 11, end: 20 }] };
  const item = { start: 12, end: 17, claim: "Keep the controls", file: saved.path, layout: "fit" };
  expect(readingBrief(scope, speech, recordings)).toContain("SCREEN source");
  const plan = (row: unknown) => checkViewports({ cues: [row] }, scope, origins);
  expect(plan(item).viewports[0]).toEqual({ start: 12, end: 17, file: saved.path,
    area: saved.area, layout: "fit", sample: 15, why: "Keep the controls" });
  expect(plan({ ...item, layout: "portrait" }).viewports[0]?.layout).toBe("portrait");
  for (const row of [{ ...item, end: 15 }, { ...item, start: 16 }, { ...item, layout: "guess" },
    { ...item, file: "elsewhere.png" }, { ...item, fullFrame: true }]) expect(() => plan(row)).toThrow();
  expect(() => readingBrief({ ...scope, ranges: [{ start: 2, end: 23 }] }, speech, recordings)).toThrow();
});

it("credits a refined filename only to the uniquely matching saved frame, even if a later attempt failed", async () => {
  const later = { type: "tool", text: "media_frame", data: { input: { ...saved, t: 17 } } };
  const calls = [...events, ...events, later];
  const verify = (bytes: string, same = false) => verifiedTrace(calls, recordings, [], new Set([saved.path]),
    async () => Buffer.from(bytes), async (_id, t) => Buffer.from(same ? "15" : String(t)));
  expect((await verify("15")).get(saved.path)?.t).toBe(15);
  expect((await verify("17")).get(saved.path)?.t).toBe(17);
  await expect(verify("neither")).rejects.toThrow(/Ambiguous/);
  await expect(verify("15", true)).rejects.toThrow(/Ambiguous/);
  const unexpected = async () => { throw new Error("Should not read discarded frames"); };
  expect((await verifiedTrace(calls, recordings, [], new Set(), unexpected, unexpected)).size).toBe(0);
  await expect(verifiedTrace([...calls, { type: "tool", text: "web_capture" }], recordings,
    [], new Set(), unexpected, unexpected)).rejects.toThrow(/external/);
});
