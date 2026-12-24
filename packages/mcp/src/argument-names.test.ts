import { describe, expect, it } from "vitest";
import { z } from "zod/v3";
import { readArguments, toolsTaking } from "./argument-names.js";
import { callAsMeant } from "./brief-tools.js";
import { clipEditsInput, timelineEditsInput } from "./mcp-schema.js";

const frame = z.object({ version: z.string().optional(), times: z.array(z.number()).min(1), width: z.number().int().positive().optional() });
const transcript = z.object({ version: z.string().optional(), from: z.number().optional(), to: z.number().optional(), detail: z.enum(["lines", "words"]).default("lines") });
const at = z.object({ time: z.number().optional(), times: z.array(z.number()).optional(), mediaId: z.string().optional(), sourceTime: z.number().optional(),
  sourceTimes: z.array(z.number()).optional(), sourceRange: z.object({ start: z.number(), end: z.number() }).optional() });
const propose = z.object({ ops: z.array(z.record(z.unknown())).optional(), description: z.string().min(1), fromVersion: z.string().optional(), intent: z.enum(["requested", "suggestion", "alternative"]),
  framing: z.union([z.object({ at: z.number() }), z.array(z.object({ at: z.number() }))]).optional(),
  timelineEdits: z.array(z.object({ kind: z.enum(["cut", "reframe", "other"]), label: z.string() })).optional(),
  range: z.object({ start: z.number(), end: z.number() }).optional() });

describe("arguments named another way", () => {
  // Each as a run sent it (test edits to 2026-12-14), where Scarlet dropped the argument or sent the call back.
  it.each([
    ["one time for a list of them", frame, { t: 962, version: "v1" }, { times: [962], version: "v1" }, "Read t as times."],
    ["times under another name", frame, { at: [57, 200] }, { times: [57, 200] }, "Read at as times."],
    ["a stretch's start and end", transcript, { start: 1710, end: 1755 }, { from: 1710, to: 1755 }, "Read start as from and end as to."],
    ["source seconds", at, { mediaId: "med_1", sourceSeconds: [2336.4, 2355.1] }, { mediaId: "med_1", sourceTimes: [2336.4, 2355.1] }, "Read sourceSeconds as sourceTimes."],
    ["one source second", at, { mediaId: "med_1", source: 2672.8 }, { mediaId: "med_1", sourceTime: 2672.8 }, "Read source as sourceTime."],
    ["both ends of a range", at, { mediaId: "med_1", from: 2672, to: 2715 }, { mediaId: "med_1", sourceRange: { start: 2672, end: 2715 } }, "Read from and to as sourceRange."],
    ["the version a save is made on", propose, { baseVersion: "v2", operations: [{ op: "x" }], description: "Cut it", intent: "requested" },
      { fromVersion: "v2", ops: [{ op: "x" }], description: "Cut it", intent: "requested" }, "Read baseVersion as fromVersion and operations as ops."],
    ["a save's description put in its intent", propose, { intent: "Moved the sponsor to the midpoint", ops: [] }, { description: "Moved the sponsor to the midpoint", intent: "requested", ops: [] },
      "Read intent as description. Its intent was read as requested."],
    ["a save with no intent", propose, { description: "Cut it" }, { description: "Cut it", intent: "requested" }, "Its intent was read as requested."],
    ["an idea said another way, which waits for the editor", propose, { description: "Cut it", intent: "suggested" }, { description: "Cut it", intent: "suggestion" }, "Its intent was read as suggestion."],
    ["an idea with its reason", propose, { intent: "Suggestion: tighten the intro" }, { description: "Suggestion: tighten the intro", intent: "suggestion" }, "Read intent as description. Its intent was read as suggestion."],
    ["one of several options", propose, { description: "B", intent: "option B" }, { description: "B", intent: "alternative" }, "Its intent was read as alternative."],
    ["what was asked for, said another way", propose, { description: "Cut it", intent: "requested by the editor" }, { description: "Cut it", intent: "requested" }, "Its intent was read as requested."],
    ["a stretch for ripple cuts", propose, { description: "x", intent: "requested", ops: [{ op: "rippleDelete" }], start: 2, end: 9 },
      { description: "x", intent: "requested", ops: [{ op: "rippleDelete" }], range: { start: 2, end: 9 } }, "Read start and end as range."],
    ["a progress note's words", z.object({ text: z.string().min(1), stage: z.string().optional() }), { message: "Placed the posts", stage: "Visuals" }, { text: "Placed the posts", stage: "Visuals" }, "Read message as text."],
    ["a name written with a capital", z.object({ name: z.string().optional(), names: z.array(z.string()).optional() }), { Name: "timeline_propose" }, { name: "timeline_propose" }, "Read Name as name."],
    ["another name written with a capital", transcript, { Start: 1710, End: 1755 }, { from: 1710, to: 1755 }, "Read Start as from and End as to."],
    ["the one recording of a list", z.object({ mediaIds: z.array(z.string()).optional() }), { mediaId: "med_1" }, { mediaIds: ["med_1"] }, "Read mediaId as mediaIds."],
  ])("reads %s", (_name, schema, given, args, note) => {
    expect(readArguments("tool", schema, given)).toEqual({ args, note });
    expect(schema.safeParse(args).success).toBe(true);
  });

  it("takes a stretch beside a save as its range only when every op is a ripple cut, which is all a range is for", () => {
    const { args, note } = readArguments("timeline_propose", propose, { description: "x", intent: "requested", ops: [{ op: "updateClip" }], start: 2, end: 9 });
    expect(args).not.toHaveProperty("range");
    expect(note).toMatch(/^timeline_propose has no start and end, so those were left out\./);
  });

  it.each([
    ["what the save does", { description: "Cut it", intent: "frame" }],
    ["a sentence that may mean it waits for the editor", { intent: "Moved the sponsor, as an alternative to the first place" }],
    ["a sentence beside a description", { description: "Cut it", intent: "Moved the sponsor to the midpoint" }],
  ])("leaves an intent that is %s for the model to say again", (_name, given) => {
    expect(readArguments("timeline_propose", propose, given)).toEqual({ args: given });
  });

  it("reads the id a tool needs", () => {
    expect(readArguments("render_status", z.object({ renderId: z.string(), inspectFile: z.boolean().optional() }), { id: "rnd_1" })).toEqual({ args: { renderId: "rnd_1" }, note: "Read id as renderId." });
  });

  it("leaves a call that names everything right exactly as it is", () => {
    const given = { times: [1], width: 640 };
    expect(readArguments("timeline_frame", frame, given)).toEqual({ args: given });
    // A name the tool has is never read as another, and one already given is never written over.
    expect(readArguments("timeline_frame", frame, { times: [1], t: 5 })).toEqual({ args: { times: [1], t: 5 },
      note: "timeline_frame has no t, so that was left out. It takes version, times and width." });
  });

  it("says what a tool has no setting for, at any depth", () => {
    expect(readArguments("timeline_transcript", transcript, { from: 1, columns: 5, words: true }).note)
      .toBe("timeline_transcript has no columns and words, so those were left out. It takes version, from, to and detail.");
    expect(readArguments("timeline_propose", propose, { description: "x", intent: "requested", framing: [{ at: 1, end: 5 }], timelineEdits: [{ kind: "cut", label: "a", start: 2 }], ops: [{ op: "addClip", anything: 1 }] }).note)
      .toBe("timeline_propose has no framing[].end and timelineEdits[].start, so those were left out.");
  });

  it("reads which edit of a save another takes the place of, given by its index", () => {
    const save = z.object({ timelineEdits: z.array(z.object({ label: z.string(), replaces: z.object({ changeId: z.string(), spot: z.number().int() }).optional() })) });
    const read = (replaces: Record<string, unknown>) => readArguments("timeline_propose", save, { timelineEdits: [{ label: "a", replaces }] });
    expect(read({ changeId: "chg_1", index: 0 })).toEqual({ args: { timelineEdits: [{ label: "a", replaces: { changeId: "chg_1", spot: 0 } }] } });
    expect(read({ changeId: "chg_1", spot: 1, index: 0 }).args).toEqual({ timelineEdits: [{ label: "a", replaces: { changeId: "chg_1", spot: 1, index: 0 } }] });
  });

  it("reads a thing and where it goes, given side by side, as the one setting that holds both", () => {
    const render = z.object({ shot: z.object({ shot: z.string(), from: z.number(), to: z.number() }).optional(), name: z.string().optional(), checkAt: z.number().optional() });
    expect(readArguments("graphic_render", render, { shot: "Me beside a card", from: 650.349, to: 656.02, name: "Pushback" })).toEqual({
      args: { shot: { shot: "Me beside a card", from: 650.349, to: 656.02 }, name: "Pushback" }, note: "Read shot, from and to as shot." });
    // Without where it goes, there is nothing to put together: the call is refused as it was, and says what is missing.
    expect(readArguments("graphic_render", render, { shot: "Me beside a card", checkAt: 650 })).toEqual({ args: { shot: "Me beside a card", checkAt: 650 } });
    expect(readArguments("graphic_render", render, { shot: { shot: "Me beside a card", from: 1, to: 2 } })).toEqual({ args: { shot: { shot: "Me beside a card", from: 1, to: 2 } } });
  });

  it("says nothing of a switch a tool doesn't have when it is turned off", () => {
    expect(readArguments("timeline_transcript", transcript, { from: 1, includeAudio: false })).not.toHaveProperty("note");
  });

  it("accepts a review title and placement without a category", () => {
    const marker = { label: "Show the example", range: { start: 7, end: 8 } };
    for (const entries of [timelineEditsInput, clipEditsInput]) {
      expect(entries.parse([marker])).toEqual([marker]);
      expect(entries.safeParse([{ ...marker, kind: "unknown" }]).success).toBe(false);
    }
    expect(clipEditsInput.parse([{ label: "Chart", clipIds: ["chart"] }])).toEqual([{ label: "Chart", clipIds: ["chart"] }]);
  });

  it("reads a kind said another way and says so, and never a decision", () => {
    const { args, note } = readArguments("timeline_propose", propose, { description: "x", intent: "requested", timelineEdits: [{ kind: "framing", label: "a" }] });
    expect(args.timelineEdits).toEqual([{ kind: "reframe", label: "a" }]);
    expect(note).toBe("Read timelineEdits[].kind “framing” as reframe.");
    // As the save's own schema has it, a cut is one kind, whatever the dialogue tools call what it takes out.
    for (const kind of ["pause", "filler", "retake", "coaching", "silence"]) {
      expect(readArguments("timeline_propose", z.object({ timelineEdits: timelineEditsInput }), { timelineEdits: [{ kind, label: "a", range: { start: 1, end: 1 } }] }))
        .toEqual({ args: { timelineEdits: [{ kind: "cut", label: "a", range: { start: 1, end: 1 } }] }, note: `Read timelineEdits[].kind “${kind}” as cut.` });
    }
    const cuts = z.object({ cuts: z.array(z.object({ kind: z.enum(["pause", "retake"]), decision: z.enum(["cut", "keep", "review"]) })) });
    const given = { cuts: [{ kind: "retake", decision: "retake" }] };
    expect(readArguments("dialogue_apply_cuts", cuts, given)).toEqual({ args: given });
    expect(readArguments("dialogue_apply_cuts", cuts, { cuts: [{ kind: "silence", decision: "cut" }] })).toEqual({ args: { cuts: [{ kind: "pause", decision: "cut" }] }, note: "Read cuts[].kind “silence” as pause." });
  });

  // A save of the second full edit of 2026-12-15 went back whole for this.
  it("reads a stretch given as its two ends", () => {
    const save = z.object({ timelineEdits: z.array(z.object({ label: z.string(), range: z.object({ start: z.number(), end: z.number() }) })) });
    expect(readArguments("timeline_propose", save, { timelineEdits: [{ label: "a", range: [262.2, 291.6] }] }).args.timelineEdits).toEqual([{ label: "a", range: { start: 262.2, end: 291.6 } }]);
    const other = { timelineEdits: [{ label: "a", range: [262.2] }, { label: "b", range: ["1", "2"] }] };
    expect(readArguments("timeline_propose", save, other).args).toEqual(other);
    // Where seconds are one of two ways to say it, or the entry needs more, a pair isn't guessed at: here it can mean words.
    const keep = z.object({ keep: z.array(z.object({ fromWord: z.number().optional(), toWord: z.number().optional(), start: z.number().optional(), end: z.number().optional() })) });
    expect(readArguments("timeline_first_cut", keep, { keep: [[12, 48]] }).args).toEqual({ keep: [[12, 48]] });
    const cuts = z.object({ cuts: z.array(z.object({ index: z.number(), start: z.number(), end: z.number(), reason: z.string() })) });
    expect(readArguments("dialogue_revise_cut", cuts, { cuts: [[12, 48]] }).args).toEqual({ cuts: [[12, 48]] });
  });

  it("reads a row of a save by what it says, and tells what it took from where", () => {
    const save = z.object({ timelineEdits: z.array(z.object({ kind: z.enum(["move", "graphic", "other"]), label: z.string().max(180), range: z.object({ start: z.number(), end: z.number() }),
      summary: z.string().max(400).optional(), reason: z.string().optional(), check: z.string().optional() })).optional() });
    const read = (row: Record<string, unknown>) => { const { args, note } = readArguments("timeline_propose", save, { timelineEdits: [row] }); return [(args.timelineEdits as unknown[])[0], note, save.safeParse(args).success]; };
    // As a finished edit had one sent back (2026-12-16).
    expect(read({ kind: "graphic", from: 355.29, to: 391.12, summary: "Showed the posts", check: "Verify both" })).toEqual([
      { kind: "graphic", range: { start: 355.29, end: 391.12 }, label: "Showed the posts", summary: "Showed the posts", check: "Verify both" },
      "Took timelineEdits[].range from its from and to and timelineEdits[].label from its summary.", true]);
    // What kind of edit it is, or what it did, is never guessed, and a row that has all it needs is as given.
    expect(read({ start: 313.3, end: 321.6, summary: "Placed the sponsor segue" })[2]).toBe(false);
    expect(read({ kind: "move", from: 1, to: 2 })[2]).toBe(false);
    expect(read({ kind: "move", label: "Segue", range: { start: 1, end: 2 }, summary: "Moved it" })).toEqual([{ kind: "move", label: "Segue", range: { start: 1, end: 2 }, summary: "Moved it" }, undefined, true]);
  });

  it("shortens words too long for their card at a sentence or a word, and says so", () => {
    const save = z.object({ timelineEdits: z.array(z.object({ check: z.string().trim().min(1).max(120).optional() })), quote: z.string().max(10).optional() });
    const read = (check: string) => readArguments("timeline_propose", save, { timelineEdits: [{ check }] });
    expect(read("Listen for the word before the cut.").note).toBeUndefined();
    const two = read("Check whether the shorter line about the usage limits still makes sense here. I kept the second take because the first one stumbles over the number.");
    expect(two.args).toEqual({ timelineEdits: [{ check: "Check whether the shorter line about the usage limits still makes sense here." }] });
    expect(two.note).toBe("Shortened timelineEdits[].check to 120 characters: that is what there is room for.");
    const one = (read("Decide whether the Greptile segue belongs after the Relativity demo or closer to the middle of the video where the earlier chapter about pricing ends").args.timelineEdits as { check: string }[])[0]!.check;
    expect(one).toBe("Decide whether the Greptile segue belongs after the Relativity demo or closer to the middle of the video where the…");
    expect(save.safeParse({ timelineEdits: [{ check: one }] }).success).toBe(true);
    // Words that find something in the footage are never rewritten.
    expect(readArguments("dialogue_apply_cuts", save, { timelineEdits: [], quote: "hello there everyone" }).args.quote).toBe("hello there everyone");
  });

  it("reads on without a setting it can't take, and holds back a save that has one", () => {
    const given = { from: 1, detail: "segments" };
    expect(readArguments("timeline_transcript", transcript, given, true)).toEqual({ args: { from: 1 },
      note: "Left out detail: Invalid enum value. Expected 'lines' | 'words', received 'segments'." });
    expect(readArguments("timeline_propose", transcript, given)).toEqual({ args: given });
  });

  it("never reads another place, or a list cut short, than the one asked for", () => {
    const loudness = z.object({ from: z.number().min(0).optional(), to: z.number().optional(), variants: z.array(z.string().max(3)).optional() }).passthrough();
    for (const given of [{ from: -1 }, { from: 2, to: "the end" }, { variants: ["a", "too long"] }]) {
      expect(readArguments("mix_loudness", loudness, given, true)).toEqual({ args: given });
    }
  });
});

describe("a call through tool_call", () => {
  it.each([
    ["args", { name: "timeline_frame", args: { times: [1] } }],
    ["the harness's own names", { ToolName: "timeline_frame", Args: { times: [1] }, ServerName: "scarlet" }],
    ["Name and Params", { Name: "timeline_frame", Params: { times: [1] } }],
    ["nothing round them", { name: "timeline_frame", times: [1] }],
    ["an empty wrapper", { name: "timeline_frame", arguments: null, times: [1] }],
    ["arguments, written out as text", { name: "timeline_frame", arguments: '{"times":[1]}' }],
  ])("is read with its arguments under %s", (_name, given) => {
    expect(callAsMeant(given)).toEqual({ name: "timeline_frame", args: { times: [1] } });
  });

  it("finds the tools that take its arguments when it names none", () => {
    const tools = new Map<string, z.ZodTypeAny>([["timeline_frame", frame], ["timeline_transcript", transcript], ["timeline_get", z.object({ from: z.number().optional() })]]);
    expect(callAsMeant({ from: 0, to: 5 })).toEqual({ args: { from: 0, to: 5 } });
    expect(toolsTaking(tools, { from: 0, to: 5 })).toEqual(["timeline_transcript"]);
    expect(toolsTaking(tools, { from: 0 })).toEqual(["timeline_transcript", "timeline_get"]);
    expect(toolsTaking(tools, { nothing: 0 })).toEqual([]);
  });
});
