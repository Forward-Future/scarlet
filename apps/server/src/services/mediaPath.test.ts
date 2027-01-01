import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, MediaAsset } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { withAvailablePosters } from "./mediaPath.js";

let root: string;
let workspace: ScarletApp;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-media-path-test-"));
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log: () => {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("skips querying media when no summary has a poster", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.insert(createProject("Empty"));
  const summaries = ctx.repos.projects.summaries();
  const prepare = vi.spyOn(ctx.db, "prepare");
  expect(await withAvailablePosters(ctx, summaries)).toBe(summaries);
  expect(prepare).not.toHaveBeenCalled();
});

it("checks N video posters with one batched media query and no per-row Zod parse", async () => {
  const { ctx } = workspace;
  const linkedFile = join(root, "external.mp4");
  writeFileSync(linkedFile, "linked");

  const storages: Array<"library" | "linked" | undefined> = ["library", undefined, "linked", "library", undefined];
  for (let i = 0; i < storages.length; i++) {
    const { id } = ctx.repos.projects.insert(createProject(`P${i}`));
    ctx.paths.ensureProject(id);
    const storage = storages[i];
    const path = storage === "linked" ? linkedFile : `clip_${i}.mp4`;
    if (storage !== "linked") writeFileSync(join(ctx.paths.media(id), path), "video");
    ctx.repos.projects.putMedia(id, {
      id: `vid_${i}`,
      name: `clip_${i}.mp4`,
      kind: "video",
      path,
      duration: 6,
      ...(storage ? { storage } : {}),
    }, "ready");
  }

  const summaries = ctx.repos.projects.summaries();
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  const mediaQueries: string[] = [];
  vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    if (!/\bFROM media\b/.test(sql)) return stmt;
    const origAll = stmt.all.bind(stmt);
    return Object.assign(Object.create(Object.getPrototypeOf(stmt)), stmt, {
      all: (...params: unknown[]) => { mediaQueries.push(sql); return origAll(...params); },
    });
  });
  const getMedia = vi.spyOn(ctx.repos.projects, "getMedia");
  const listMedia = vi.spyOn(ctx.repos.projects, "listMedia");
  const parse = vi.spyOn(MediaAsset, "parse");

  const resolved = await withAvailablePosters(ctx, summaries);
  expect(resolved.map(s => s.poster?.mediaId)).toEqual(summaries.map(s => s.poster?.mediaId));
  expect(mediaQueries).toHaveLength(1);
  expect(mediaQueries[0]).toContain("removed_at IS NULL");
  expect(getMedia).not.toHaveBeenCalled();
  expect(listMedia).not.toHaveBeenCalled();
  expect(parse).not.toHaveBeenCalled();
});

it("respects removed_at and falls back when a poster file is missing on disk or not a video", async () => {
  const { ctx } = workspace;

  const removedProj = ctx.repos.projects.insert(createProject("Removed poster")).id;
  ctx.paths.ensureProject(removedProj);
  writeFileSync(join(ctx.paths.media(removedProj), "first.mp4"), "first");
  writeFileSync(join(ctx.paths.media(removedProj), "second.mp4"), "second");
  ctx.repos.projects.putMedia(removedProj, { id: "rem_1", name: "first.mp4", kind: "video", path: "first.mp4", duration: 2 }, "ready");
  ctx.repos.projects.putMedia(removedProj, { id: "rem_2", name: "second.mp4", kind: "video", path: "second.mp4", duration: 10 }, "ready");

  const missingProj = ctx.repos.projects.insert(createProject("Missing poster")).id;
  ctx.paths.ensureProject(missingProj);
  writeFileSync(join(ctx.paths.media(missingProj), "backup.mp4"), "backup");
  ctx.repos.projects.putMedia(missingProj, { id: "mis_1", name: "gone.mp4", kind: "video", path: "gone.mp4", duration: 4 }, "ready");
  ctx.repos.projects.putMedia(missingProj, { id: "mis_2", name: "backup.mp4", kind: "video", path: "backup.mp4", duration: 1 }, "ready");

  const emptyProj = ctx.repos.projects.insert(createProject("No files")).id;
  ctx.paths.ensureProject(emptyProj);
  ctx.repos.projects.putMedia(emptyProj, { id: "emp_1", name: "gone.mp4", kind: "video", path: "gone.mp4", duration: 4 }, "ready");

  const graphicProj = ctx.repos.projects.insert(createProject("Graphic")).id;
  ctx.paths.ensureProject(graphicProj);
  writeFileSync(join(ctx.paths.media(graphicProj), "card.mov"), "gfx");
  ctx.repos.projects.putMedia(graphicProj, { id: "gfx_1", name: "card.mov", kind: "graphic", path: "card.mov", duration: 4 }, "ready");

  const summaries = ctx.repos.projects.summaries().map(summary =>
    summary.id === graphicProj ? { ...summary, poster: { mediaId: "gfx_1", time: 1 } } : summary,
  );
  // Soft-remove rem_1 after the summary snapshot was taken.
  ctx.db.prepare("UPDATE media SET removed_at = ? WHERE id = 'rem_1'").run(new Date().toISOString());

  const getMedia = vi.spyOn(ctx.repos.projects, "getMedia");
  const resolved = await withAvailablePosters(ctx, summaries);
  const posterById = new Map(resolved.map(s => [s.id, s.poster]));

  expect(posterById.get(removedProj)).toEqual({ mediaId: "rem_2", time: 2 });
  expect(posterById.get(missingProj)).toEqual({ mediaId: "mis_2", time: 0.5 });
  expect(posterById.get(emptyProj)).toBeNull();
  expect(posterById.get(graphicProj)).toEqual({ mediaId: "gfx_1", time: 1 });
  expect(getMedia.mock.calls).toEqual([["gfx_1"]]);
});
