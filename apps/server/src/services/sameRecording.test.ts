import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, sha256 } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { lipSync, lipSyncIdentity, type LipSyncStretch } from "./lipSync.js";
import { pictureReader, type VideoMedia } from "./pictureReading.js";
import { savedSpeakerTurns } from "./recordingSpeakers.js";

let dir: string, app: ScarletApp, reads: number[], logs: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-same-recording-"));
  reads = []; logs = [];
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: {}, log: line => logs.push(line) });
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A new project holding this recording, fingerprinted. */
function recording(more: Record<string, unknown> = {}, bytes = "camera original"): VideoMedia {
  const { ctx } = app, { id: projectId } = ctx.repos.projects.insert(createProject("Project"));
  ctx.paths.ensureProject(projectId);
  const file = join(ctx.paths.media(projectId), "source.mp4"), id = "med_" + projectId.replace(/\W/g, "");
  writeFileSync(file, bytes);
  const { size, mtimeMs, ctimeMs } = statSync(file);
  ctx.repos.projects.putMedia(projectId, { id, name: "source", path: "source.mp4", kind: "video", duration: 180, fps: 30, width: 1920, height: 1080,
    previewClock: { frameRate: "30/1", startPts: 0 }, hash: sha256(bytes), fingerprintStamp: { size, mtimeMs, ctimeMs }, ...more } as never, "ready");
  return { ...ctx.repos.projects.getMedia(id)!, projectId };
}
/** As a new engine would: nothing in memory. */
const reader = (version = "1") => pictureReader<string>({ name: "test", window: 60, askedOnly: true, identity: m => version + m.hash,
  read: async (_ctx, _media, _file, { index }) => { reads.push(index); return "window " + index; } });
/** The whole recording, once its reading is saved too: an answer can come before the last save lands. */
async function ask(media: VideoMedia, version?: string) {
  const { ready } = await reader(version).read(app.ctx, media, {});
  await saved();
  return ready.map(w => w.value);
}
async function saved() { while (app.ctx.pending.size) await Promise.allSettled([...app.ctx.pending]); }
const ALL = ["window 0", "window 1", "window 2"];

it("answers from what another project read of the same file, and keeps it as its own", async () => {
  const first = recording(), second = recording();
  await reader().read(app.ctx, first, { from: 0, to: 120 });
  await saved();
  expect(await ask(second)).toEqual(ALL);
  // Only the window the first project never read.
  expect(reads).toEqual([0, 1, 2]);
  expect(logs.filter(line => line.includes("reading_reused what=test"))).toHaveLength(1);
  // The first project and its files go. The second has all of it still.
  app.ctx.db.prepare("DELETE FROM projects WHERE id = ?").run(first.projectId);
  rmSync(app.ctx.paths.project(first.projectId), { recursive: true });
  expect(await ask(second)).toEqual(ALL);
  expect(reads).toHaveLength(3);
});

it("keeps what it took at once, before it reads anything itself", async () => {
  const first = recording(), second = recording();
  await ask(first);
  await ask(second);
  const file = (media: VideoMedia) => readFileSync(join(app.ctx.paths.waveforms(media.projectId), media.id + ".test.json"), "utf8");
  expect(file(second)).toBe(file(first));
  expect(file(second)).not.toContain(first.projectId);
});

it.each<[string, () => VideoMedia, string?]>([
  ["other bytes", () => recording({}, "another recording")],
  ["another version of the reading", () => recording(), "2"],
  ["another audio track", () => recording({ audioTrack: 1, hasAudio: true, audioStreams: [{ index: 0 }, { index: 1 }] })],
  ["colors read another way", () => recording({ color: { hdr: "hlg" } })],
  ["a file changed since its fingerprint", () => {
    const media = recording();
    utimesSync(join(app.ctx.paths.media(media.projectId), "source.mp4"), 1, 1);
    return media;
  }],
])("reads the recording itself for %s", async (_, next, version) => {
  await ask(recording());
  expect(await ask(next(), version)).toEqual(ALL);
  expect(reads).toHaveLength(6);
});

it.each<[string, (first: VideoMedia) => void]>([
  ["in the trash", first => app.ctx.repos.projects.softDelete(first.projectId)],
  ["out of its project's Media", first => app.ctx.db.prepare("UPDATE media SET removed_at = 'now' WHERE id = ?").run(first.id)],
  ["damaged", first => writeFileSync(join(app.ctx.paths.waveforms(first.projectId), first.id + ".test.json"), '{"identity":"1')],
  ["changed on disk", first => writeFileSync(join(app.ctx.paths.media(first.projectId), "source.mp4"), "edited since")],
])("never uses a reading that is %s", async (_, spoil) => {
  const first = recording(), second = recording();
  await ask(first);
  spoil(first);
  expect(await ask(second)).toEqual(ALL);
  expect(reads).toHaveLength(6);
});

it("reads Log and PQ footage again: what it was turned into isn't in a reading's name", async () => {
  for (const color of [{ log: "slog3" }, { hdr: "pq" }]) {
    reads = [];
    await ask(recording({ color }));
    await ask(recording({ color }));
    expect(reads).toHaveLength(6);
  }
});

it("takes the speaker turns of the same recording, by number, unless the editor said whose microphone is whose", async () => {
  const { ctx } = app, turns = [{ start: 0, end: 4, speaker: 0 }, { start: 4, end: 9, speaker: 1 }];
  const first = recording({ hasAudio: true }), second = recording({ hasAudio: true });
  const from = (await savedSpeakerTurns(ctx, first.projectId, first))!, to = (await savedSpeakerTurns(ctx, second.projectId, second))!;
  mkdirSync(ctx.paths.waveforms(first.projectId), { recursive: true });
  writeFileSync(from, JSON.stringify(turns));
  expect(await ctx.speakers.turns(ctx, second.projectId, second)).toEqual(turns);
  expect(JSON.parse(readFileSync(to, "utf8"))).toEqual(turns);
  expect(to).not.toBe(from);
  // With roles, or with a damaged file, it analyses the recording: here there is no sound to read.
  const roles = { voiceRoles: { me: 1, other: 2 }, audioStreams: [{ index: 0 }, { index: 1 }, { index: 2 }], hasAudio: true };
  const third = recording(roles), fourth = recording(roles);
  writeFileSync((await savedSpeakerTurns(ctx, third.projectId, third))!, JSON.stringify(turns));
  await expect(ctx.speakers.turns(ctx, fourth.projectId, fourth)).rejects.toThrow();
  writeFileSync(from, "[{");
  writeFileSync(to, "[{");
  const fifth = recording({ hasAudio: true });
  await expect(ctx.speakers.turns(ctx, fifth.projectId, fifth)).rejects.toThrow();
});

it("takes the lip-sync stretches it would measure itself, and leaves the ones the other project asked for", async () => {
  const { ctx } = app, first = recording({ hasAudio: true }), second = recording({ hasAudio: true });
  const measured = (from: number, to: number): LipSyncStretch => ({ from, to, unmeasured: "No face is in frame." });
  writeFileSync(join(ctx.paths.waveforms(first.projectId), first.id + ".lip-sync.json"), JSON.stringify({ identity: lipSyncIdentity(first),
    stretches: { "10-40": measured(10, 40), "77-99": measured(77, 99) } }));
  const answer = await lipSync(ctx, second, { from: 10, to: 40, count: 1 });
  expect(answer.stretches).toEqual([measured(10, 40)]);
  const own = JSON.parse(readFileSync(join(ctx.paths.waveforms(second.projectId), second.id + ".lip-sync.json"), "utf8"));
  expect(Object.keys(own.stretches)).toEqual(["10-40"]);
});

it("finds the recording by its fingerprint, without reading every recording", () => {
  const plan = app.ctx.db.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM media m JOIN projects p ON p.id = m.project_id
    WHERE json_extract(m.json, '$.hash') = ? AND m.project_id <> ? AND p.deleted_at IS NULL LIMIT 8`).all("", "") as { detail: string }[];
  expect(plan.map(step => step.detail).join("\n")).toMatch(/media_by_hash/);
});
