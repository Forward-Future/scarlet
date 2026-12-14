import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mergeEvidence } from "../src/mergeEvidence.ts";
import { planSourceLayout } from "../src/sourceLayout.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "scarlet-merge-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const hash = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const receipt = { postId: "123", embed: "https://example.com/post", pages: ["https://example.com"], originalSha256: hash("post") };
const save = (dir: string, file: string, obj: unknown) => writeFileSync(join(dir, file), JSON.stringify(obj));
const read = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));

function fixture(name: string, kind: "named" | "reading", start: number, end: number, speaker = "speaker") {
  const dir = join(root, name);
  mkdirSync(dir);
  const meta = { project: "project-" + name, head: "head-" + name, skill: hash("skill-" + name) };
  const media = [{ id: speaker, hash: hash("voice"), duration: 35 }, { id: "screen", hash: hash("screen"), duration: 40 }];
  if (kind === "named") media.push({ id: "reel", hash: hash("reel"), duration: 6 });
  save(dir, "input.json", { ...meta, media, instruction: name });
  const files: Record<string, string> = {};
  function capture(file: string, parentFile?: string) {
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(25), Buffer.from(name + file)]);
    writeFileSync(join(dir, file), bytes);
    files[file] = hash(bytes);
    return { file, parentFile, author: name, why: name,
      origin: { tool: "media_frame", mediaId: kind === "named" ? "reel" : "screen", t: 3, area: [5, 5, 80, 80] } };
  }
  const sources = [capture("same.png")];
  if (kind === "named") sources.push(capture("reply.png", "same.png"));
  const cues = [{ mediaId: speaker, start, end, kind, sources, claim: name }];
  save(dir, "evidence.json", { ...meta, cues, files, task: "task-" + name, model: "model", effort: "medium",
    recordedTools: ["media_frame"], unchanged: true, publicOrigins: kind === "named" ? { "same.png": receipt } : {} });
  return dir;
}

it("merges isolated projects by source hash, preserving thread links, receipts and the originating task of every file", () => {
  const a = fixture("post", "named", 7, 9);
  const b = fixture("before", "reading", 1, 7, "other-camera-id");
  const c = fixture("after", "reading", 9, 15);
  const out = join(root, "output");
  const data = mergeEvidence([a, b, c], out);
  const input = read(out, "input.json");
  expect(input.media.map((m: { id: string }) => m.id)).toEqual(["speaker", "screen", "reel"]);
  expect(input).toMatchObject({ project: data.project, head: data.head, skill: data.skill });
  expect(read(out, "evidence.json")).toEqual(JSON.parse(JSON.stringify(data)));
  expect(data.cues.map(cue => [cue.mediaId, cue.start])).toEqual([["speaker", 1], ["speaker", 7], ["speaker", 9]]);
  expect(Object.keys(data.files)).toHaveLength(4);
  for (const [index, dir] of [a, b, c].entries()) {
    const pass = data.passes[index]!;
    expect(pass.evidenceSha256).toEqual(hash(readFileSync(join(dir, "evidence.json"))));
    expect(pass.skill).toEqual(read(dir, "input.json").skill);
    for (const [oldName, name] of Object.entries(pass.names)) {
      expect(data.filePass[name]).toBe(index);
      expect(data.files[name]).toBe(hash(readFileSync(join(dir, oldName))));
      expect(data.files[name]).toBe(hash(readFileSync(join(out, name))));
    }
  }
  const [original, reply] = data.cues[1]!.sources;
  expect(reply!.parentFile).toBe(original!.file);
  expect(data.publicOrigins[original!.file]).toEqual(receipt);
  const sizes = new Map(Object.keys(data.files).map(file => [file, { width: 450, height: 200 }]));
  const plan = planSourceLayout(data.cues, sizes, { x: 0, y: 0, width: 600, height: 500, gap: 10 });
  expect(plan).toHaveLength(3);
  expect(plan[1]).toMatchObject({ file: reply!.file, parentFile: original!.file });
  expect(() => mergeEvidence([out], join(root, "nested"))).toThrow(/original source passes/);
  expect(() => mergeEvidence([a], out)).toThrow(/exist/i);
  expect(() => mergeEvidence([a], join(a, "subfolder"))).toThrow(/inside/);
});

it("fails closed on overlap and trims only readings when explicitly asked, recording splits and full removals", () => {
  const reading = fixture("read", "reading", 1, 15, "another-id");
  const posts = fixture("post", "named", 3, 6);
  const last = fixture("post2", "named", 12, 17);
  const covered = fixture("covered", "reading", 15, 16);
  const out = join(root, "test");
  expect(() => mergeEvidence([reading, posts], out)).toThrow(/overlap/);
  expect(existsSync(out)).toBe(false);
  const result = mergeEvidence([reading, posts, last, covered], out, true);
  expect(result.cues.map(c => [c.start, c.end])).toEqual([[1, 3], [3, 6], [6, 12], [12, 17]]);
  expect(result.trims.map(t => t.kept)).toEqual([[{ start: 1, end: 3 }, { start: 6, end: 12 }], []]);
  expect(result.cues[0]!.sources[0]!.file).toBe(result.cues[2]!.sources[0]!.file);
  expect(read(reading, "evidence.json").cues[0]).toMatchObject({ start: 1, end: 15 });
  expect(() => mergeEvidence([posts, posts], join(root, "x"), true)).toThrow(/overlap/);
  expect(() => mergeEvidence([reading, reading], join(root, "y"), true)).toThrow(/overlap/);
});

it("keeps gaps without reserving screen time and refuses a source available only in a different pass", () => {
  const a = fixture("social", "named", 3, 5);
  const b = fixture("other", "reading", 2, 6);
  const evidence = read(a, "evidence.json");
  evidence.cues.push({ kind: "named", mediaId: "speaker", start: 4, end: 8, claim: "Missing", gap: "Not found", sources: [] });
  save(a, "evidence.json", evidence);
  expect(mergeEvidence([a], join(root, "gaps")).cues[1]?.gap).toBe("Not found");
  const other = read(b, "evidence.json");
  other.cues[0].sources[0].origin.mediaId = "reel";
  save(b, "evidence.json", other);
  expect(() => mergeEvidence([a, b], join(root, "new"), true)).toThrow(/Unknown source/);
});

it.each(["duration", "hash", "head", "bytes", "parent", "receipt", ...(process.platform === "win32" ? [] : ["link"])])("rejects invalid %s without leaving a partial result", problem => {
  const a = fixture("read", "reading", 1, 3), b = fixture("social", "named", 6, 9);
  const input = read(b, "input.json"), evidence = read(b, "evidence.json");
  if (problem === "duration") input.media[0].duration++;
  if (problem === "hash") input.media[0].hash = hash("other");
  if (problem === "head") evidence.head = "stale";
  if (problem === "bytes") writeFileSync(join(b, "same.png"), "changed");
  if (problem === "parent") evidence.cues[0].sources[1].parentFile = "unknown.png";
  if (problem === "receipt") evidence.publicOrigins["gone.png"] = receipt;
  if (problem === "link") {
    rmSync(join(b, "same.png"));
    symlinkSync(join(a, "same.png"), join(b, "same.png"));
    evidence.files["same.png"] = read(a, "evidence.json").files["same.png"];
  }
  save(b, "input.json", input);
  save(b, "evidence.json", evidence);
  const out = join(root, "test");
  expect(() => mergeEvidence([a, b], out)).toThrow();
  expect(existsSync(out)).toBe(false);
});
