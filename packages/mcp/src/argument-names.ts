import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import type { ToolResult } from "./tool-result.js";

/**
 * What a call's arguments mean when some are named another way. The SDK drops an argument a tool has no parameter for
 * without a word, so a run that asked timeline_transcript for `start` to `end` read the whole edit, and one that gave
 * timeline_frame `t` was told `times` was missing: over 300 arguments dropped and about 90 calls refused in the 21,420
 * calls of the test edits to 2026-12-14. An argument that plainly names a parameter the tool has is read as it, and whatever is left over
 * is said, so the model never thinks a setting took hold that didn't.
 */
const SAME: readonly (readonly string[])[] = [
  ["version", "fromVersion", "baseVersion", "versionId", "baseVersionId"],
  ["ops", "operations", "steps"],
  ["from", "start"],
  ["to", "end"],
  ["time", "times", "t", "at", "timestamp", "timestamps", "seconds"],
  ["sourceTime", "sourceTimes", "source", "sourceSeconds"],
  ["mediaId", "mediaIds"],
  ["text", "message"],
];
/** The same for a field inside an argument: what the schema calls it, and what a run called it. */
const INSIDE: Readonly<Record<string, string>> = { spot: "index" };
/** The two ends of a stretch, and the parameters that take both as one. */
const ENDS: readonly (readonly [string, string])[] = [["start", "end"], ["from", "to"]];
const STRETCHES = ["range", "sourceRange"];
/** A save's `range` is only for ripple cuts across every track, so a stretch given beside anything else isn't one. */
const cutsOnly = (args: Record<string, unknown>) => Array.isArray(args.ops) && args.ops.length > 0 && args.ops.every(op => isRecord(op) && op.op === "rippleDelete");
/**
 * What a save is, in words `intent` doesn't take. Whether the editor asked for it is the model's to say, so words that
 * say neither are refused, as they were: only a sentence about the edit, put there instead of in `description`, is one
 * that was asked for.
 */
const INTENTS: readonly (readonly [string, RegExp])[] = [["requested", /^(?:request|asked)/i], ["suggestion", /^(?:suggest|propos|idea|recommend|optional\b)/i], ["alternative", /^(?:alternat|options?\b|variant|variation)/i]];
const MAYBE_WAITS = /suggest|propos|idea|recommend|option|alternat|varia(?:nt|tion)/i;
/**
 * What a `kind` was called, and what the parameter calls it, whichever of these it has. A save names a cut "cut", where
 * the dialogue tools name what it takes out: refused, the save was sent again for that word (2026-12-15).
 */
const SAID: Readonly<Record<string, readonly string[]>> = { silence: ["pause", "cut"], note: ["coaching"], framing: ["reframe"], retake: ["cut"], pause: ["cut"], filler: ["cut"], coaching: ["cut"] };
/** Words the editor reads on a card or beside the work. One a little too long for it sent a whole save back (44 times to 2026-12-14). */
const SHOWN = new Set(["check", "label", "summary", "reason", "description", "stageResult"]);

export interface ReadArguments { args: Record<string, unknown>; note?: string }

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const list = (names: readonly string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;

/** The value as the parameter takes it: as given, as a list of one, or the one item of a list. */
function fitting(parameter: z.ZodTypeAny, value: unknown): { value: unknown } | undefined {
  const ways = [value, [value], ...(Array.isArray(value) && value.length === 1 ? value : [])];
  const found = ways.findIndex(way => parameter.safeParse(way).success);
  return found < 0 ? undefined : { value: ways[found] };
}

type Def = { typeName?: string; innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny; type?: z.ZodTypeAny; effect?: { type: string };
  options?: z.ZodTypeAny[]; values?: string[]; unknownKeys?: string; catchall?: z.ZodTypeAny; checks?: Array<{ kind: string; value?: number }> };

/** Text that fits `most` characters: its first sentences if they say most of it, or else its words up to there and "…". */
function shortened(text: string, most: number): string {
  const sentence = Math.max(...[...text.slice(0, most).matchAll(/[.!?](?=\s)/g)].map(m => m.index + 1), 0);
  if (sentence > most / 2) return text.slice(0, sentence);
  const words = text.slice(0, most - 1);
  return `${words.slice(0, Math.max(words.lastIndexOf(" "), most / 2)).replace(/[\s,;:–—-]+$/, "")}…`;
}

/** The object a parameter takes, under what makes it optional. */
function objectOf(type: z.ZodTypeAny | undefined): z.ZodObject<z.ZodRawShape> | undefined {
  const def = type?._def as Def | undefined;
  return def?.typeName === "ZodObject" ? type as z.ZodObject<z.ZodRawShape> : def?.innerType || def?.schema ? objectOf(def.innerType ?? def.schema) : undefined;
}

interface Found {
  /** The path of each name the schema has no field for, such as `cuts[].occurrence`. */
  left: Set<string>;
  /** Words shortened to fit their card. */
  short: Set<string>;
  /** What a row left out, and what it was read from. */
  filled: Set<string>;
  /** A kind called another name. */
  said: Set<string>;
}
const empty = (): Found => ({ left: new Set(), short: new Set(), filled: new Set(), said: new Set() });

/**
 * A list's item with what it needs from what it says: its stretch from two ends beside the rest, and its title from the
 * sentence about it. A save went back whole for a row of `{kind, from, to, summary}` (2026-12-16). What kind of edit it
 * is stays the model's to say.
 */
function rowOf(shape: z.ZodRawShape, value: Record<string, unknown>, found: Found, path: string): Record<string, unknown> {
  const row = { ...value }, needs = (name: string) => row[name] === undefined && !!shape[name] && !shape[name]!.isOptional();
  const ends = needs("range") ? ENDS.find(pair => pair.every(end => !shape[end] && row[end] !== undefined)) : undefined, range = ends && { start: row[ends[0]], end: row[ends[1]] };
  if (range && shape.range!.safeParse(range).success) {
    row.range = range;
    for (const end of ends!) delete row[end];
    found.filled.add(`${path}.range from its ${list(ends!)}`);
  }
  if (needs("label") && shape.summary && typeof row.summary === "string") { row.label = row.summary; found.filled.add(`${path}.label from its summary`); }
  return row;
}

/** The value with its words as its schema takes them, and in `found` what of it the schema has no room for. */
function reading(type: z.ZodTypeAny, value: unknown, found: Found, path = ""): unknown {
  const def = type._def as Def;
  switch (def.typeName) {
    case "ZodOptional": case "ZodNullable": case "ZodDefault": case "ZodCatch": case "ZodReadonly": return reading(def.innerType!, value, found, path);
    case "ZodEffects": return def.effect?.type === "preprocess" ? value : reading(def.schema!, value, found, path);
    case "ZodString": {
      const most = def.checks!.find(check => check.kind === "max")?.value;
      if (typeof value !== "string" || !most || value.trim().length <= most || !SHOWN.has(path.slice(path.lastIndexOf(".") + 1))) return value;
      found.short.add(`${path} to ${most} characters`);
      return shortened(value.trim(), most);
    }
    case "ZodEnum": {
      // Only what a thing is called. A decision said another way is the model's to say again: `decision: "retake"` was once read as a cut.
      const said = typeof value === "string" && /(?:^|\.)kind$/.test(path) && !def.values!.includes(value) ? SAID[value]?.find(name => def.values!.includes(name)) : undefined;
      if (!said) return value;
      found.said.add(`${path} “${value as string}” as ${said}`);
      return said;
    }
    case "ZodArray": return Array.isArray(value) ? value.map(item => reading(def.type!, item, found, `${path}[]`)) : value;
    case "ZodUnion": {
      const taken = def.options!.find(option => option.safeParse(reading(option, value, empty())).success);
      return taken ? reading(taken, value, found, path) : value;
    }
    case "ZodObject": {
      const shape = (type as z.ZodObject<z.ZodRawShape>).shape;
      // A stretch given as its two ends, where they are all it takes. Where they are one of two ways to say it, the pair
      // can be the other: `keep: [[12, 48]]` meant words, and was read as seconds (2026-12-15).
      if (Array.isArray(value) && value.length === 2 && value.every(end => typeof end === "number") && shape.start && shape.end && !shape.start.isOptional() && !shape.end.isOptional()) {
        const stretch = { start: value[0], end: value[1] };
        return type.safeParse(stretch).success ? stretch : value;
      }
      if (!isRecord(value)) return value;
      const row = path.endsWith("[]") ? rowOf(shape, value, found, path) : value;
      const drops = def.unknownKeys === "strip" && (def.catchall?._def as Def | undefined)?.typeName === "ZodNever";
      const meant = (key: string) => shape[key] ? undefined : Object.keys(INSIDE).find(name => INSIDE[name] === key && shape[name] && row[name] === undefined);
      return Object.fromEntries(Object.entries(row).map(([given, held]) => {
        const key = path && meant(given) || given;
        const at = path ? `${path}.${key}` : key;
        if (shape[key]) return [key, reading(shape[key]!, held, found, at)];
        // A switch it doesn't have, turned off, is what the model gets.
        if (drops && held !== undefined && held !== null && held !== false) found.left.add(at);
        return [key, held];
      }));
    }
    default: return value;
  }
}

/** Settings that say where to look. */
const PLACE = /^(?:from|to|start|end|at|around|times?|range)$/;

/** Read `given` as `tool`'s parameters. `reads` marks a tool that changes nothing: it goes ahead without an optional setting it can't take. */
export function readArguments(tool: string, parameters: z.ZodTypeAny, given: Record<string, unknown>, reads = false): ReadArguments {
  const { shape } = parameters as z.ZodObject<z.ZodRawShape>;
  const args = { ...given };
  const notes: string[] = [], took: string[] = [];
  const open = (name: string) => !!shape[name] && args[name] === undefined;
  const take = (names: readonly string[], name: string, value: unknown) => {
    for (const key of names) delete args[key];
    args[name] = value;
    took.push(`${list(names)} as ${name}`);
  };
  // A parameter that holds a thing and where it goes, given as the thing's name with where it goes beside it:
  // graphic_render's `shot: {shot, from, to}` as shot, from and to.
  for (const name of Object.keys(args)) {
    const whole = typeof args[name] === "string" ? objectOf(shape[name]) : undefined;
    if (!whole?.shape[name]) continue;
    const parts = [name, ...Object.keys(whole.shape).filter(key => key !== name && !shape[key] && args[key] !== undefined)];
    const value = Object.fromEntries(parts.map(key => [key, args[key]]));
    if (parts.length > 1 && whole.safeParse(value).success) take(parts, name, value);
  }
  for (const key of Object.keys(args)) {
    if (shape[key] || args[key] === undefined || args[key] === null) continue;
    // agy writes its own arguments with a capital, and copied it here: `{"Name": "timeline_propose"}`.
    const small = key.charAt(0).toLowerCase() + key.slice(1);
    for (const name of small !== key && shape[small] ? [small] : SAME.find(row => row.includes(small)) ?? []) {
      const fit = open(name) && fitting(shape[name]!, args[key]);
      if (fit) { take([key], name, fit.value); break; }
    }
  }
  for (const [first, last] of ENDS) {
    if (shape[first] || shape[last] || args[first] === undefined || args[last] === undefined) continue;
    const stretch = { start: args[first], end: args[last] };
    const name = STRETCHES.find(name => open(name) && shape[name]!.safeParse(stretch).success && !(name === "range" && shape.ops && !cutsOnly(args)));
    if (name) take([first, last], name, stretch);
  }
  if (args.id !== undefined && !shape.id) {
    const ids = Object.keys(shape).filter(name => name.endsWith("Id") && open(name) && !shape[name]!.isOptional());
    if (ids.length === 1) take(["id"], ids[0]!, args.id);
  }
  // Every save in a request says whether it was asked for, and most were: leaving it out, or putting the description
  // there, sent a whole save back to be written again (22 times in the same edits).
  if (shape.intent && !shape.intent.safeParse(args.intent).success && (args.intent === undefined || typeof args.intent === "string")) {
    const said = typeof args.intent === "string" ? args.intent.trim() : "", sentence = said.includes(" ") && open("description");
    const means = INTENTS.find(([, word]) => word.test(said))?.[0] ?? (!said || sentence && !MAYBE_WAITS.test(said) ? "requested" : undefined);
    if (means) {
      if (sentence) take(["intent"], "description", said);
      args.intent = means;
      notes.push(`Its intent was read as ${means}.`);
    }
  }
  if (took.length) notes.unshift(`Read ${list(took)}.`);

  const found = empty(), read = reading(parameters, args, found) as Record<string, unknown>, { left, short, filled, said } = found;
  if (said.size) notes.push(`Read ${list([...said])}.`);
  if (filled.size) notes.push(`Took ${list([...filled])}.`);
  if (short.size) notes.push(`Shortened ${list([...short])}: that is what there is room for.`);
  if (left.size) notes.push(`${tool} has no ${list([...left])}, so ${left.size > 1 ? "those were" : "that was"} left out.` +
    ([...left].some(name => shape[name] === undefined && !/[.[]/.test(name)) ? ` It takes ${list(Object.keys(shape))}.` : ""));
  if (reads) {
    const checked = parameters.safeParse(read);
    for (const { path: [name], message } of checked.success ? [] : checked.error.issues) {
      // What it reads is never swapped for something else: a recording, a version, a stretch or a list it can't take is
      // still refused. Only a single value that says how to answer is left out.
      if (typeof name !== "string" || !(name in read) || !shape[name]?.isOptional() || /(ids?|version)$/i.test(name) ||
        PLACE.test(name) || typeof read[name] === "object") continue;
      delete read[name];
      notes.push(`Left out ${name}: ${message}.`);
    }
  }
  return { args: read, ...(notes.length && { note: notes.join(" ") }) };
}

/** The tools that take these arguments as they stand, every one of them. */
export function toolsTaking(parameters: ReadonlyMap<string, z.ZodTypeAny>, args: Record<string, unknown>): string[] {
  return [...parameters].flatMap(([name, schema]) => {
    const found = empty();
    return schema.safeParse(reading(schema, args, found)).success && !found.left.size ? [name] : [];
  });
}

type CallTool = (request: { method: "tools/call"; params: { name: string; arguments?: unknown } }, extra: unknown) => Promise<ToolResult>;

/** Every tool's call is read this way before the SDK checks it, and what was read or left out is said after its result. */
export function readArgumentNames(server: McpServer, parameters: ReadonlyMap<string, z.ZodTypeAny>, reads: (tool: string) => boolean) {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, CallTool> })._requestHandlers;
  const called = handlers?.get("tools/call");
  // Without it a call is checked as it was sent, which is no reason to stop a run from editing.
  if (!handlers || !called) return;
  handlers.set("tools/call", async (request, extra) => {
    const { name, arguments: given = {} } = request.params, schema = parameters.get(name);
    if (!schema || !isRecord(given)) return called(request, extra);
    const { args, note } = readArguments(name, schema, given, reads(name));
    const result = await called({ ...request, params: { ...request.params, arguments: args } }, extra);
    return note ? { ...result, content: [...result.content, { type: "text" as const, text: note }] } : result;
  });
}
