import { expect, it, vi } from "vitest";
import { JoinChecks } from "./join-checks.js";
import { json, noteUnmeasured, unmeasured, type ToolResult } from "./tool-result.js";

const body = (r: ToolResult) => JSON.parse((r.content[0] as { text: string }).text);

it("returns finished cuts in their original slots and delivers late measurement warnings on collection", async () => {
  const checks = new JoinChecks();
  let release!: () => void, runs = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const earlyRead = vi.fn(), lateRead = vi.fn();
  const ready = { status: "review", start: 3, end: 4, reason: "Repeated pickup", repeatAtJoin: { text: "hola" }, audio: [{ levels: [-20] }] };
  let finished!: () => void;
  const measured = new Promise<void>(resolve => { finished = resolve; });
  const run: Parameters<JoinChecks["collect"]>[3] = async publish => {
    runs++;
    publish(1, ready, earlyRead);
    await gate;
    noteUnmeasured("microphone", new Error("no samples"));
    publish(0, { status: "adjusted", audio: [{ words: ["hola"] }] }, lateRead);
    finished();
  };
  const poll = () => checks.collect("batch", "cut", 2, run, 5);
  expect(body(await poll())).toMatchObject({ status: "measuring", pendingCuts: [0],
    joins: [{ status: "pending" }, ready] });
  expect(earlyRead).toHaveBeenCalledTimes(1);
  release();
  await measured;
  expect(lateRead).not.toHaveBeenCalled();
  const missed = new Map<string, string>();
  const [a, b] = await unmeasured.run(missed, () => Promise.all([poll(), poll()]));
  expect(body(a)).toEqual(body(b));
  expect(body(a).joins[0].audio[0].words).toEqual(["hola"]);
  expect(lateRead).toHaveBeenCalledTimes(1);
  expect(earlyRead).toHaveBeenCalledTimes(1);
  expect(missed.get("microphone")).toContain("no samples");
  expect(runs).toBe(1);
  await poll();
  expect(runs).toBe(2);
});

it("delivers a failed background measurement and permits a fresh attempt", async () => {
  const checks = new JoinChecks();
  let fail!: (err: Error) => void;
  const work = new Promise<ToolResult>((_, reject) => { fail = reject; });
  const poll = () => checks.collect("single", "version", 1, () => work, 5);
  expect(body(await poll()).pendingCuts).toEqual([0]);
  fail(new Error("missing recording"));
  await expect(poll()).rejects.toThrow("missing recording");
  expect(body(await checks.collect("single", "version", 1, async () => json({ status: "adjusted" }), 5))).toEqual({ status: "adjusted" });
});

it("counts a finished single check only when its caller collects the evidence", async () => {
  const checks = new JoinChecks(), inspected = vi.fn();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = { status: "review", audio: [{ levels: [-12] }] };
  let finished!: () => void;
  const measured = new Promise<void>(resolve => { finished = resolve; });
  const poll = () => checks.collect("single", "v1", 1, async publish => {
    await gate;
    publish(0, reading, inspected);
    finished();
    return json(reading);
  }, 5);
  expect(body(await poll()).pendingCuts).toEqual([0]);
  release();
  await measured;
  expect(inspected).not.toHaveBeenCalled();
  expect(body(await poll())).toEqual(reading);
  expect(inspected).toHaveBeenCalledTimes(1);
});

it("does not count an inspection when its edge readings were left out of the response", async () => {
  const checks = new JoinChecks(), inspected = vi.fn();
  const result = await checks.collect("batch", "v1", 1, async publish => {
    publish(0, { status: "review", audio: ["a".repeat(45_000)] }, inspected);
  }, 5);
  expect(body(result)).toEqual({ version: "v1", joins: [{ status: "review" }], evidenceLeftOut: [0] });
  expect(inspected).not.toHaveBeenCalled();
});

it("respects a tighter maxChars budget by shedding prose fields on unchanged joins first", async () => {
  const checks = new JoinChecks(1_000);
  const big = "word ".repeat(60);
  const result = await checks.collect("tight", "v1", 4, async publish => {
    publish(0, { status: "review", start: 1, end: 2, reason: "kept reason", removes: big, plays: big, audio: [{ edge: "start" }] });
    publish(1, { status: "unchanged", start: 3, end: 4, reason: big, removes: big, plays: big, notes: [big], audio: [{ edge: "start" }] });
    publish(2, { status: "unchanged", start: 5, end: 6, reason: big, removes: big, plays: big, notes: [big], audio: [{ edge: "start" }] });
    publish(3, { status: "snapped", start: 7, end: 8, reason: "snapped reason", removes: big, plays: big, audio: [{ edge: "start" }] });
  }, 5);
  const text = (result.content[0] as { text: string }).text;
  expect(text.length).toBeLessThanOrEqual(1_000);
  const parsed = JSON.parse(text);
  expect(parsed.joins).toHaveLength(4);
  // Every join retains its status and range; review join keeps its reason while unchanged joins shed theirs.
  expect(parsed.joins[0]).toMatchObject({ status: "review", start: 1, end: 2, reason: "kept reason" });
  expect(parsed.joins[1]).toMatchObject({ status: "unchanged", start: 3, end: 4 });
  expect(parsed.joins[1]).not.toHaveProperty("reason");
  expect(parsed.joins[1]).not.toHaveProperty("removes");
  expect(parsed.evidenceLeftOut).toEqual(expect.arrayContaining([1, 2]));
});

it("keeps to the limit when no join could be heard back, saying why once with the cuts it is about", async () => {
  const checks = new JoinChecks(9_000);
  const why = "m1: Transcription isn't available. The speech model stopped.";
  const other = "m2: This recording has no sound to read.";
  const cut = (i: number) => ({ start: i * 5 + .317, end: i * 5 + .983 });
  const result = await checks.collect("unread", "v1", 100, async publish => {
    for (let i = 0; i < 100; i++) publish(i, { originalRange: cut(i), status: "unchanged", ...cut(i), reason: "The recording is quiet at both boundaries.",
      audio: [{ edge: "start", levels: "-60 -61 | -60" }], unreadJoinAudio: i === 7 ? [why, other] : [why] });
  }, 5);
  const said = (result.content[0] as { text: string }).text;
  expect(said.length).toBeLessThanOrEqual(9_000);
  const { joins, unreadJoinAudio } = JSON.parse(said);
  expect(joins).toEqual(Array.from({ length: 100 }, (_, i) => expect.objectContaining({ status: "unchanged", ...cut(i) })));
  expect(unreadJoinAudio).toEqual([{ reason: why, cuts: Array.from({ length: 100 }, (_, i) => i) }, { reason: other, cuts: [7] }]);
  // A list that fits says it on each join, as it always did.
  const few = await checks.collect("few", "v1", 2, async publish => {
    for (let i = 0; i < 2; i++) publish(i, { status: "unchanged", ...cut(i), unreadJoinAudio: [why] });
  }, 5);
  expect(body(few)).toEqual({ version: "v1", joins: [0, 1].map(i => ({ status: "unchanged", ...cut(i), unreadJoinAudio: [why] })) });
});

it.each([50, 100])("keeps to the limit with every join when %i cuts each failed to be heard back for reasons of their own, and counts the reasons it leaves out", async count => {
  const checks = new JoinChecks(9_000);
  const cut = (i: number) => ({ start: i * 5 + .317, end: i * 5 + .983 });
  // A speech run that leaves nothing behind names its own temporary file.
  const why = (i: number) => [1, 2].map(side => `m1: ENOENT: no such file or directory, open '/tmp/speech/reading_${1000 + i}_${side}.json'`);
  const read = (from: number) => checks.collect(`from ${from}`, "v1", count - from, async publish => {
    for (let i = from; i < count; i++) publish(i - from, { originalRange: cut(i), status: "unchanged", ...cut(i), reason: "The recording is quiet at both boundaries.", unreadJoinAudio: why(i) });
  }, 5);
  const said = ((await read(0)).content[0] as { text: string }).text;
  expect(said.length).toBeLessThanOrEqual(9_000);
  const { joins, unreadJoinAudio, unreadJoinAudioLeftOut, evidenceLeftOut } = JSON.parse(said);
  expect(joins).toEqual(Array.from({ length: count }, (_, i) => expect.objectContaining({ status: "unchanged", ...cut(i) })));
  // The first reasons say what went wrong. The others are counted, and their cuts named, to be checked again.
  const all = Array.from({ length: count }, (_, i) => why(i).map(reason => ({ reason, cuts: [i] }))).flat();
  expect(unreadJoinAudio.length).toBeGreaterThan(1);
  expect(unreadJoinAudio).toEqual(all.slice(0, unreadJoinAudio.length));
  expect(unreadJoinAudioLeftOut).toBe(all.length - unreadJoinAudio.length);
  expect(evidenceLeftOut).toEqual(expect.arrayContaining(all.slice(unreadJoinAudio.length).map(({ cuts }) => cuts[0])));
  expect(body(await read(count - 2)).joins).toMatchObject([{ unreadJoinAudio: why(count - 2) }, { unreadJoinAudio: why(count - 1) }]);
});

it("keeps to the limit when every join has something to say", async () => {
  const checks = new JoinChecks(9_000);
  const cut = (i: number) => ({ start: i * 5 + .317, end: i * 5 + .983 });
  const reason = "The start is in sound at -18 dBFS with no quiet or low point within 0.75 s.";
  const error = "This range is not a nonempty range inside version v1 (0–500.00 s).";
  const collect = async (key: string, reading: (i: number) => Record<string, unknown>) => {
    const result = await checks.collect(key, "v1", 100, async publish => { for (let i = 0; i < 100; i++) publish(i, reading(i)); }, 5);
    const text = (result.content[0] as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(9_000);
    return JSON.parse(text) as { joins: Array<Record<string, unknown>>; evidenceLeftOut: number[] };
  };
  const loud = await collect("loud", i => i % 20 ? { originalRange: cut(i), status: "review", ...cut(i), reason, inSound: ["start"], repeatAtJoin: { text: "and then" } } : { error });
  expect(loud.joins).toHaveLength(100);
  loud.joins.forEach((join, i) => expect(join).toMatchObject(i % 20 ? { status: "review", ...cut(i) } : { error }));
  // The first ones keep what was measured. Each that lost some is named.
  expect(loud.joins[1]).toMatchObject({ reason, inSound: ["start"], repeatAtJoin: { text: "and then" } });
  expect(loud.joins[99]).toEqual({ status: "review", ...cut(99) });
  expect(loud.evidenceLeftOut).toEqual(loud.joins.flatMap((join, i) => join.error || join.originalRange ? [] : [i]));
  // Ranges that can't be checked have nothing but the reason: the list stops where they no longer fit, and names the rest.
  const refused = await collect("refused", i => ({ error: `cuts[${i}]: ${error} ${error}` }));
  expect(refused.joins.length).toBeGreaterThan(40);
  expect(refused.joins.at(-1)).toEqual({ error: `cuts[${refused.joins.length - 1}]: ${error} ${error}` });
  expect(refused.evidenceLeftOut).toEqual(Array.from({ length: 100 - refused.joins.length }, (_, k) => refused.joins.length + k));
});
