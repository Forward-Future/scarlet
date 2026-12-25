/** What a call gave that nothing reads, said back beside its result: the call still runs as it would have. */
import "./cutSummaries.testkit.js";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, Task, type AgentId } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip, type Timeline, type Transcript } from "@scarlet/timeline";
import { createScarletMcpServer } from "./server.js";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";

const words = ["One", "two", "three", "four."].map((text, i) => ({ text, start: i, end: i + 0.5 }));
const transcript: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 4, text: "One two three four.", words }] };

let mock: MockServer;
beforeAll(async () => { mock = await startMockServer(makeState({ transcripts: { m1: transcript } })); });
afterAll(() => mock.close());
beforeEach(() => {
  const tl = emptyTimeline("prj_test");
  tl.tracks.find(t => t.kind === "video")!.clips = [makeMediaClip("m1", 0, 4, 0, { id: "talk" })];
  mock.state.timeline = { ...tl, version: "v1" } as Timeline;
  mock.requests.length = 0;
});

async function connect(agent: AgentId = "claude") {
  const task = Task.parse({ id: "tsk_1", state: "running", projectId: "prj_test", kind: "edit", agent, instruction: "Edit", context: {},
    hostId: "host_a", createdBy: { type: "human", name: "Editor" } });
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", agent, taskId: task.id, task, author: { type: "agent", id: agent, name: agent } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown>) => await c.callTool({ name, arguments: args }) as CallToolResult;
const texts = (r: CallToolResult) => r.content.flatMap(c => c.type === "text" ? [c.text] : []);

it("runs a call that gives a parameter its tool doesn't have, and names it beside the tool's own", async () => {
  const c = await connect();
  try {
    const plain = await call(c, "timeline_transcript", {});
    const asked = await call(c, "timeline_transcript", { speaker: "host", words: true });
    expect(asked.isError).toBeFalsy();
    // The result is the tool's own, whole and first; what went unread follows it.
    expect(texts(asked).slice(0, -1)).toEqual(texts(plain));
    expect(texts(asked).at(-1)).toBe("timeline_transcript has no speaker and words, so those were left out. It takes version, from, to and detail.");
  } finally { await c.close(); }
});

it("says nothing when every argument was read", async () => {
  const c = await connect();
  try {
    expect(texts(await call(c, "timeline_transcript", { from: 0, to: 4 })).join("\n")).not.toContain("left out");
  } finally { await c.close(); }
});

it("names a field inside an argument by where it was given, once however many items gave it", async () => {
  const c = await connect();
  try {
    const said = texts(await call(c, "frame_contact_sheet_batch", { windows: [{ mediaId: "m1", from: 0, to: 1, label: "a" }, { mediaId: "m1", from: 1, to: 2, label: "b" }] }));
    expect(said.at(-1)).toBe("frame_contact_sheet_batch has no windows[].label, so that was left out.");
  } finally { await c.close(); }
});

it("says it of a tool called through tool_call too, about that tool's parameters", async () => {
  const c = await connect("gemini");
  try {
    const said = texts(await call(c, "tool_call", { name: "timeline_transcript", arguments: { granularity: "words" } }));
    expect(said.filter(t => t.includes("left out"))).toEqual(["timeline_transcript has no granularity, so that was left out. It takes version, from, to and detail."]);
  } finally { await c.close(); }
});

it("names what was given wrong beside the error it led to", async () => {
  const c = await connect();
  try {
    const failed = await call(c, "timeline_at", { moment: 2 });
    expect(failed.isError).toBe(true);
    expect(texts(failed).at(-1)).toMatch(/^timeline_at has no moment, so that was left out\. It takes /);
  } finally { await c.close(); }
});

it("saves an edit whose op gives a field Scarlet doesn't have, and names the field", async () => {
  const c = await connect();
  try {
    const clip = { id: "b1", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 1, timelineIn: 5, muted: true, volume: 0 };
    const saved = await call(c, "timeline_propose", { intent: "requested", description: "Added a clip", reason: "Shows the page.", ops: [{ op: "addClip", trackId: "v1", clip }] });
    expect(saved.isError, texts(saved).join("\n")).toBeFalsy();
    expect(mock.requests.some(r => r.method === "POST" && r.path.endsWith("/changes"))).toBe(true);
    expect(texts(saved)).toContain("Not used, since Scarlet has no such field: addClip clip.muted.");
  } finally { await c.close(); }
});

it("names a field a clip's patch or a whole timeline gives that no clip has", async () => {
  const c = await connect();
  try {
    const save = { intent: "requested", description: "Muted a clip", reason: "Music only." };
    const patched = await call(c, "timeline_propose", { ...save, ops: [{ op: "updateClip", clipId: "talk", patch: { muted: true, label: "Talk", transitionIn: null } }] });
    expect(texts(patched)).toContain("Not used, since Scarlet has no such field: updateClip patch.muted.");
    const { version: _version, ...tl } = structuredClone(mock.state.timeline) as Timeline;
    Object.assign(tl.tracks.find(t => t.kind === "video")!.clips[0]!, { muted: true });
    const whole = await call(c, "timeline_propose", { ...save, timeline: tl as unknown as Record<string, unknown> });
    expect(texts(whole)).toContain("Not used, since Scarlet has no such field: timeline.tracks[].clips[].muted.");
  } finally { await c.close(); }
});

it("names what an effect or a mask doesn't read once, with where it goes", async () => {
  const c = await connect();
  try {
    const clip = { id: "b1", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 1, timelineIn: 5, muted: true, volume: 0,
      mask: { type: "circle" }, effects: [{ type: "blur", radius: 4, params: {} }] };
    const said = texts(await call(c, "timeline_propose", { intent: "requested", description: "Added a clip", reason: "Shows the page.", ops: [{ op: "addClip", trackId: "v1", clip }] }));
    expect(said).toContain("Not used, since Scarlet has no such field: addClip clip.muted.");
    const ignored = said.filter(t => t.startsWith("ignored"));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toContain('{"mask":"linear","keys":["type"]}');
    expect(ignored[0]).toContain('{"effect":"blur","keys":["radius"]}');
  } finally { await c.close(); }
});

it("gives an edit named by its clips their range beside a cut whose range goes on whole frames", async () => {
  const c = await connect();
  try {
    const clip = { id: "b1", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 1, timelineIn: 5, volume: 0 };
    const saved = await call(c, "timeline_propose", { intent: "requested", description: "Cut and added", reason: "Tighter.",
      ops: [{ op: "addClip", trackId: "v1", clip }, { op: "rippleDelete", start: 0.51, end: 0.99 }],
      timelineEdits: [{ kind: "broll", label: "Page", reason: "Shows the page.", clipIds: ["b1"] }, { kind: "cut", label: "Pause", reason: "Tighter.", range: { start: 0.51, end: 0.51 } }] });
    expect(saved.isError, texts(saved).join("\n")).toBeFalsy();
    const sent = mock.requests.findLast(r => r.method === "POST" && r.path.endsWith("/changes"))!.body as { ops: Array<{ op: string; start: number; end: number }>; timelineEdits: Array<{ range: { start: number; end: number }; clipIds?: string[] }> };
    const cut = sent.ops.find(op => op.op === "rippleDelete")!, removed = cut.end - cut.start;
    expect(cut.start).not.toBe(0.51);
    expect(sent.timelineEdits[0]!.clipIds).toBeUndefined();
    expect(sent.timelineEdits[0]!.range.start).toBeCloseTo(5 - removed, 3);
    expect(sent.timelineEdits[0]!.range.end).toBeCloseTo(6 - removed, 3);
    expect(sent.timelineEdits[1]!.range.start).toBeCloseTo(cut.start, 9);
  } finally { await c.close(); }
});

it("names a misspelled parameter beside the refusal its absence led to", async () => {
  const c = await connect();
  try {
    const refused = await call(c, "timeline_propose", { summary: "Muted a clip", intent: "requested", ops: [] });
    expect(refused.isError).toBe(true);
    expect(texts(refused).at(-1)).toMatch(/^timeline_propose has no summary, so that was left out\. It takes ops, /);
  } finally { await c.close(); }
});

it("includes the failing window index when frame_contact_sheet_batch rejects an activity window over 12 s", async () => {
  const c = await connect();
  try {
    const refused = await call(c, "frame_contact_sheet_batch", {
      windows: [
        { mediaId: "m1", from: 0, to: 5, mode: "activity" },
        { mediaId: "m1", from: 10, to: 30, mode: "activity" },
      ],
    });
    expect(refused.isError).toBe(true);
    expect(texts(refused).join("\n")).toContain("windows.1");
  } finally { await c.close(); }
});

it("explains that leave and voiceIn belong inside each entry of cuts in dialogue_check_join", async () => {
  const c = await connect();
  try {
    const withVoiceIn = await call(c, "dialogue_check_join", { version: "v1", cuts: [{ start: 1, end: 2 }], voiceIn: 0.04 });
    expect(withVoiceIn.isError).toBe(true);
    expect(texts(withVoiceIn).join("\n")).toContain("Put voiceIn inside each entry of cuts, not at the top level");
    const withBoth = await call(c, "dialogue_check_join", { version: "v1", cuts: [{ start: 1, end: 2 }], leave: 0.15, voiceIn: 0.04 });
    expect(withBoth.isError).toBe(true);
    expect(texts(withBoth).join("\n")).toContain("Put leave and voiceIn inside each entry of cuts, not at the top level");
    const withRange = await call(c, "dialogue_check_join", { version: "v1", cuts: [{ start: 1, end: 2 }], start: 1, end: 2 });
    expect(withRange.isError).toBe(true);
    expect(texts(withRange).join("\n")).toContain("Give either one range or a cuts list, not both.");
  } finally { await c.close(); }
});
