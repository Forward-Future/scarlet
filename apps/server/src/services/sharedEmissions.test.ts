import { mkdtempSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HeardAudio } from "@scarlet/render";
import { createProject, sha256 } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { CLASSES, SAMPLE_RATE } from "../transcribe/ctcAlign.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { emissionStore } from "./recordingAudio.js";
import { sharedEmissions } from "./sharedEmissions.js";

let dir: string, app: ScarletApp;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-shared-emissions-"));
  app = createApp({ dataDir: join(dir, "data"), skillsSeedDir: join(dir, "empty-seed"), env: {}, log: () => {} });
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

const SAMPLES = 90 * SAMPLE_RATE;

async function recording(bytes = "same recording", more: Record<string, unknown> = {}) {
  const { ctx } = app, { id: projectId } = ctx.repos.projects.insert(createProject("Project"));
  ctx.paths.ensureProject(projectId);
  const file = join(ctx.paths.media(projectId), "talk.wav"), id = "med_" + projectId.replace(/\W/g, "");
  writeFileSync(file, bytes);
  const { size, mtimeMs, ctimeMs } = statSync(file);
  ctx.repos.projects.putMedia(projectId, { id, name: "talk", path: "talk.wav", kind: "audio", duration: 90, hasAudio: true,
    hash: sha256(bytes), fingerprintStamp: { size, mtimeMs, ctimeMs }, ...more } as never, "ready");
  const store = await emissionStore(ctx, projectId, file);
  return { id, projectId, file, store, find: (audio?: HeardAudio, from = file) => sharedEmissions(ctx, projectId, id, from, audio)() };
}

async function save(path: string, windows: number[]) {
  const store = (await EmissionFile.open(path, SAMPLES))!;
  for (const i of windows) {
    const [from, to] = store.chunks[i]!.keep;
    await store.write(i, new Float32Array((to - from) * CLASSES).fill(-1 - i));
  }
  await store.close();
}

it("finds the store another project filled for the same recording, past one that has none", async () => {
  const empty = await recording(), filled = await recording(), mine = await recording();
  await save(empty.store, []);
  expect(await mine.find()).toBeUndefined();
  await save(filled.store, [0, 2]);
  expect(await mine.find()).toBe(filled.store);
});

it("finds none for other bytes, another track, another file, a changed file or a project in the trash", async () => {
  const other = await recording();
  await save(other.store, [0]);
  expect(await (await recording("another recording")).find()).toBeUndefined();
  const mine = await recording();
  expect(await mine.find({ audioTrack: 1 })).toBeUndefined();
  expect(await mine.find(undefined, other.file)).toBeUndefined();
  const changed = await recording();
  utimesSync(changed.file, 1, 1);
  expect(await changed.find()).toBeUndefined();
  expect(await mine.find()).toBe(other.store);
  app.ctx.db.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), other.projectId);
  expect(await mine.find()).toBeUndefined();
});

it("copies only the windows asked for, and none from a store cut short", async () => {
  const donor = join(dir, "donor.bin");
  await save(donor, [0, 1, 2]);
  const mine = (await EmissionFile.open(join(dir, "mine.bin"), SAMPLES))!;
  expect(await mine.take(donor, [1, 3])).toEqual([3]);
  expect(mine.missing(0, mine.frames)).toEqual([0, 2, 3]);
  expect((await mine.read(...mine.chunks[1]!.keep))[0]).toBe(-2);
  truncateSync(donor, statSync(donor).size / 2);
  expect(await mine.take(donor, [0, 2])).toEqual([2]);
  await mine.close();
});
