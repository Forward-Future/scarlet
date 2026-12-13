/** Merge isolated sourcePass results on their original speech clocks, leaving every input untouched. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { cli, isMain, main } from "./args.ts";
import { overlap, subtract } from "./intervals.ts";
import { checkedPath, fileComponent, writeJson } from "./paths.ts";
import { checkCues } from "./sourcePass.ts";

interface Recording { id: string; hash: string; duration: number }
interface Fingerprint { project: string; head: string; skill: string }
interface Origin { tool: "media_frame"; mediaId: string; t: number; area: unknown }
interface Source { file: string; author: string; why: string; origin: Origin; parentFile?: string }
interface Cue { fullFrame?: boolean; group?: boolean; mediaId: string; start: number; end: number; kind: string; claim: string; sources: Source[]; gap?: string }
interface Pass extends Fingerprint {
  task: string; model: string; effort: string; unchanged: boolean; recordedTools: string[];
  cues: Cue[]; files: Record<string, string>; publicOrigins?: Record<string, unknown>; offer?: string;
}
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const sha256 = (s: string) => /^[0-9a-f]{64}$/.test(s);
const label = (s: unknown) => typeof s === "string" && s.trim().length > 0;

function reconcile(rows: Cue[], preferPosts: boolean) {
  const trims = [];
  const cues: Cue[] = [];
  const playable = rows.filter(c => c.sources.length);
  for (const row of rows) {
    const conflicts = row.sources.length ? playable.filter(c => c !== row && c.mediaId === row.mediaId && overlap(c, row)) : [];
    if (conflicts.length) {
      const reading = row.kind === "reading";
      assert(preferPosts && conflicts.every(c => (c.kind === "reading") !== reading),
        `Source cues overlap on ${row.mediaId} at ${row.start}–${row.end}. Check the original passes.`);
      if (reading) {
        const kept = subtract([row], conflicts);
        trims.push({ reading: row, posts: conflicts.map(c => c.sources.map(s => s.file)), kept });
        cues.push(...kept.map(r => ({ ...row, ...r })));
        continue;
      }
    }
    cues.push(row);
  }
  return { cues: cues.sort((a, b) => a.mediaId.localeCompare(b.mediaId) || a.start - b.start), trims };
}

export function mergeEvidence(dirs: string[], out: string, preferPosts = false) {
  assert(dirs.length, "Specify one or more source passes");
  const destination = join(realpathSync(dirname(resolve(out))), basename(resolve(out)));
  const media = new Map<string, Recording>(), ids = new Map<string, string>();
  const rows: Cue[] = [], origins = new Map<string, Origin>();
  const files: Record<string, string> = {}, filePass: Record<string, number> = {}, publicOrigins: Record<string, unknown> = {};
  const copies = new Map<string, string>();
  const passes = dirs.map((dir, index) => {
    assert(!destination.startsWith(realpathSync(dir) + sep), "Output cannot be inside an input pass");
    const at = (name: string) => checkedPath(dir, join(dir, fileComponent(name)));
    const a = readFileSync(at("input.json")), b = readFileSync(at("evidence.json"));
    const input: Fingerprint & { media: Recording[] } = JSON.parse(a.toString());
    const e: Pass = JSON.parse(b.toString());
    assert(!("passes" in e), "Supply the original source passes, not a previously merged bundle");
    assert([e.head, e.project, e.task, e.model, e.effort].every(label) && sha256(e.skill) && e.unchanged === true &&
      e.project === input.project && e.head === input.head && e.skill === input.skill, "Source pass fingerprint mismatch");
    assert(Array.isArray(e.recordedTools) && e.recordedTools.every(label) && Array.isArray(input.media) && input.media.length,
      "Incomplete source pass");
    const local = new Map<string, Recording>();
    for (const m of input.media) {
      assert(label(m.id) && sha256(m.hash) && Number.isFinite(m.duration) && m.duration > 0 &&
        !local.has(m.id) && (!ids.has(m.id) || ids.get(m.id) === m.hash), "Invalid or conflicting source ID or hash");
      const match = media.get(m.hash) ?? m;
      assert(match.duration === m.duration, "Conflicting source durations");
      ids.set(m.id, m.hash);
      media.set(m.hash, match);
      local.set(m.id, match);
    }
    const recording = (id: string) => {
      const m = local.get(id);
      assert(m, "Unknown source in this pass: " + id);
      return m;
    };
    const names = new Map<string, string>();
    const localOrigins = new Map<string, Origin>();
    for (const c of e.cues) for (const { file, origin } of c.sources) {
      if (localOrigins.has(file)) assert.deepEqual(localOrigins.get(file), origin, "Conflicting capture origins");
      assert(origin.tool === "media_frame" && Number.isFinite(origin.t) && origin.t >= 0 &&
        origin.t < recording(origin.mediaId).duration, "Invalid capture clock");
      localOrigins.set(file, origin);
    }
    checkCues(e, new Map(input.media.map(m => [m.id, m.duration])), localOrigins, true);
    assert.deepEqual(Object.keys(e.files).sort(), [...localOrigins.keys()].sort(), "Capture inventory mismatch");
    assert(Object.keys(e.publicOrigins ?? {}).every(f => localOrigins.has(f)), "Orphan public receipt");
    for (const [file, origin] of localOrigins) {
      const name = `p${index + 1}_${names.size + 1}.png`;
      names.set(file, name);
      files[name] = e.files[file]!;
      filePass[name] = index;
      copies.set(name, at(file));
      origins.set(name, { ...origin, mediaId: recording(origin.mediaId).id });
      if (Object.hasOwn(e.publicOrigins ?? {}, file)) publicOrigins[name] = e.publicOrigins![file];
    }
    for (const c of e.cues) rows.push({ ...c, mediaId: recording(c.mediaId).id, sources: c.sources.map(s => {
      const file = names.get(s.file)!;
      return { ...s, file, origin: origins.get(file)!, ...(s.parentFile && { parentFile: names.get(s.parentFile)! }) };
    }) });
    const { project, head, skill, task, model, effort, recordedTools, offer } = e;
    return { project, head, skill, task, model, effort, recordedTools, offer, input, names: Object.fromEntries(names),
      inputSha256: hash(a), evidenceSha256: hash(b) };
  });
  const { cues, trims } = reconcile(rows, preferPosts);
  checkCues({ cues }, new Map([...media.values()].map(m => [m.id, m.duration])), origins, true);
  // Composite IDs identify the bundle. Each file points to the task that actually captured it.
  const key = hash(JSON.stringify({ passes, preferPosts })).slice(0, 16);
  const fingerprint = { project: "merged_" + key, head: key, skill: hash(JSON.stringify(passes.map(p => p.skill))) };
  const common = (field: "model" | "effort") => passes.every(p => p[field] === passes[0]![field]) ? passes[0]![field] : "mixed";
  const evidence = { ...fingerprint, task: "merged_" + key, model: common("model"), effort: common("effort"),
    unchanged: true, recordedTools: [...new Set(passes.flatMap(p => p.recordedTools))].sort(),
    passes, filePass, preferPosts, trims, publicOrigins, files, cues };
  mkdirSync(destination, { mode: 0o700 });
  try {
    writeJson(join(destination, "input.json"), { ...fingerprint, media: [...media.values()], passes }, destination);
    for (const [name, path] of copies) {
      const bytes = readFileSync(path);
      assert(bytes.length > 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && hash(bytes) === files[name],
        "Missing or changed PNG capture " + name);
      writeFileSync(join(destination, name), bytes, { mode: 0o600, flag: "wx" });
    }
    writeJson(join(destination, "evidence.json"), evidence, destination);
    return evidence;
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}

const usage = "mergeEvidence.ts --pass DIR [--pass DIR ...] --out NEW_DIR [--prefer-posts]";
if (isMain(import.meta.url)) void main(async () => {
  const { values, positionals } = cli({ pass: { type: "string", multiple: true }, out: { type: "string" },
    "prefer-posts": { type: "boolean" } }, usage);
  assert(values.pass?.length && values.out && !positionals.length, usage);
  const result = mergeEvidence(values.pass, values.out, values["prefer-posts"]);
  console.log(result.passes.length, "passes,", result.cues.length, "cues,", result.trims.length, "readings trimmed. See evidence.json for details.");
});
