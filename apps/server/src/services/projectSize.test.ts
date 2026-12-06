import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { invalidateProjectSize, measureProjectSize, withProjectSizes } from "./projectSize.js";
import { clearClaimedCache, claimProjectCache } from "./storage.js";

let root: string;
let workspace: ScarletApp;
let projectId: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-project-size-test-"));
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log: () => {} });
  projectId = workspace.ctx.repos.projects.insert(createProject("Size fixture")).id;
  workspace.ctx.paths.ensureProject(projectId);
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("measures project media, assets, and nested cache directories separately while skipping symlinks and clearing leftovers", async () => {
  const { ctx } = workspace;
  const mediaFile = join(ctx.paths.media(projectId), "clip.mp4");
  writeFileSync(mediaFile, Buffer.alloc(10_000));
  const graphicsDir = join(ctx.paths.graphics(projectId), "gfx_1");
  mkdirSync(graphicsDir, { recursive: true });
  writeFileSync(join(graphicsDir, "index.html"), Buffer.alloc(500));

  const proxyChunkDir = join(ctx.paths.proxies(projectId), "parts-v1-" + "a".repeat(64));
  mkdirSync(proxyChunkDir, { recursive: true });
  writeFileSync(join(proxyChunkDir, "chunk-000.mp4"), Buffer.alloc(4_000));
  writeFileSync(join(ctx.paths.segments(projectId), "b".repeat(64) + ".mp4"), Buffer.alloc(2_500));
  writeFileSync(join(ctx.paths.renders(projectId), "rnd_1.mp4"), Buffer.alloc(1_500));
  writeFileSync(join(ctx.paths.waveforms(projectId), "clip.bin"), Buffer.alloc(300));

  // Files being cleared and symlinks outside the project must not be counted.
  writeFileSync(join(ctx.paths.segments(projectId), ".clearing-" + "c".repeat(64) + ".mp4"), Buffer.alloc(9_000));
  const outsideDir = join(root, "outside-dir");
  mkdirSync(outsideDir, { recursive: true });
  const outside = join(outsideDir, "outside-secret.bin");
  writeFileSync(outside, Buffer.alloc(50_000));
  if (process.platform !== "win32") {
    symlinkSync(outside, join(ctx.paths.media(projectId), "symlinked.bin"));
  }
  symlinkSync(outsideDir, join(ctx.paths.media(projectId), "linked-dir"), "junction");

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 10_000 + 500 + 4_000 + 2_500 + 1_500 + 300,
    cacheBytes: 4_000 + 2_500 + 1_500 + 300,
  });
});

it("deduplicates hardlinks within a project while still counting a hardlink shared with an external file once", async () => {
  const { ctx } = workspace;
  const externalOriginal = join(root, "camera-original.mov");
  writeFileSync(externalOriginal, Buffer.alloc(8_192));
  const copyA = join(ctx.paths.media(projectId), "copy-a.mov");
  const copyB = join(ctx.paths.media(projectId), "copy-b.mov");
  linkSync(externalOriginal, copyA);
  linkSync(externalOriginal, copyB);

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 8_192,
    cacheBytes: 0,
  });
});

it("includes linked external media using recorded fingerprint size, falling back to disk stat without double-counting", async () => {
  const { ctx } = workspace;
  const unstamped = join(root, "linked-unstamped.mp4");
  writeFileSync(unstamped, Buffer.alloc(6_000));
  const missingLinked = join(root, "missing-drive-clip.mov");

  // Stamped linked file counts even if its drive is disconnected (zero disk I/O).
  ctx.repos.projects.putMedia(projectId, {
    id: "med_stamped",
    name: "Stamped.mov",
    kind: "video",
    path: join(root, "offline-external-drive", "Stamped.mov"),
    storage: "linked",
    fingerprintStamp: { size: 25_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  // Duplicate reference to the same linked path is counted only once.
  ctx.repos.projects.putMedia(projectId, {
    id: "med_stamped_dup",
    name: "Stamped dup.mov",
    kind: "video",
    path: join(root, "offline-external-drive", "Stamped.mov"),
    storage: "linked",
    fingerprintStamp: { size: 25_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  // Unstamped linked file falls back to stat().
  ctx.repos.projects.putMedia(projectId, {
    id: "med_unstamped",
    name: "Unstamped.mp4",
    kind: "video",
    path: unstamped,
    storage: "linked",
  }, "ready");
  // Missing unstamped linked file is skipped cleanly without throwing.
  ctx.repos.projects.putMedia(projectId, {
    id: "med_missing",
    name: "Missing.mov",
    kind: "video",
    path: missingLinked,
    storage: "linked",
  }, "ready");

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 31_000,
    cacheBytes: 0,
  });
});

it("caches size measurements briefly and refreshes on media/update changes or storage cache cleanup", async () => {
  const { ctx } = workspace;
  const seg = "d".repeat(64) + ".mp4";
  writeFileSync(join(ctx.paths.media(projectId), "a.mp4"), Buffer.alloc(4_000));
  writeFileSync(join(ctx.paths.segments(projectId), seg), Buffer.alloc(3_000));

  const first = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(first[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 3_000 });

  // Disk write without metadata change hits the warm cache inside the TTL.
  writeFileSync(join(ctx.paths.renders(projectId), "rnd_late.mp4"), Buffer.alloc(2_000));
  const cached = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(cached[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 3_000 });

  // Clearing cached files via storage cleanup invalidates immediately.
  const claimed = claimProjectCache(ctx, projectId, ["segments"]);
  await clearClaimedCache(ctx, projectId, claimed);
  const afterClear = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(afterClear[0]).toMatchObject({ sizeBytes: 6_000, cacheBytes: 2_000 });

  // Explicit invalidation also refreshes immediately.
  writeFileSync(join(ctx.paths.media(projectId), "b.mp4"), Buffer.alloc(1_000));
  invalidateProjectSize(ctx, projectId);
  const afterInvalidate = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(afterInvalidate[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 2_000 });
});
