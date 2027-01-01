import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { defaultVideoFolder, listFolderVideos, writeFolderVideoMeta } from "../services/videoFolders.js";
import { findLocalMatches } from "./existingMedia.js";
import { computeLocalSha256, inspectLocalFile, quickFingerprint, readCachedFingerprint } from "./fileFingerprints.js";

let sandbox: string;
let homeDir: string;
let workspace: Awaited<ReturnType<typeof createApp>>;

const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

function makeLargeBytes(seed: number, length = 1024 * 1024): Buffer {
  const buf = Buffer.alloc(length);
  // Fill deterministic pseudo-random-ish pattern across the entire file.
  let state = (seed >>> 0) || 1;
  for (let i = 0; i < length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf.writeUInt32BE(state, i);
  }
  return buf;
}

beforeEach(async () => {
  sandbox = mkdtempSync(join(tmpdir(), "scarlet-existing-media-"));
  homeDir = join(sandbox, "home");
  mkdirSync(homeDir, { recursive: true });
  workspace = await createApp({
    dataDir: join(sandbox, "data"),
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
  });
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(sandbox, { recursive: true, force: true });
});

it("computes deterministic quick fingerprints and rejects false positives with identical sampled windows", async () => {
  const bytesA = makeLargeBytes(42, 1024 * 1024);
  const bytesB = Buffer.from(bytesA);
  // Flip a single byte strictly between sample windows (offset 100 KiB is between 0..64 KiB and 1/3..1/3+64 KiB).
  bytesB[100 * 1024] ^= 0xff;
  const bytesC = Buffer.from(bytesA);
  // Flip a byte inside the trailing sample window.
  bytesC[bytesC.length - 16] ^= 0xff;

  const dir = defaultVideoFolder(workspace.ctx);
  mkdirSync(dir, { recursive: true });
  const fileA = join(dir, "raw-take.mp4");
  const fileB = join(sandbox, "other-take.mp4");
  const fileC = join(sandbox, "trailer-diff.mp4");
  writeFileSync(fileA, bytesA);
  writeFileSync(fileB, bytesB);
  writeFileSync(fileC, bytesC);

  const fpA = await quickFingerprint(fileA);
  const fpB = await quickFingerprint(fileB);
  const fpC = await quickFingerprint(fileC);

  // Same sampled windows -> same quickHash; trailing difference -> different quickHash.
  expect(fpA.quickHash).toBe(fpB.quickHash);
  expect(fpA.quickHash).not.toBe(fpC.quickHash);

  // Stage 1 (no sha256) spots the candidate and asks for full verification.
  const [stage1] = await findLocalMatches(workspace.ctx, [{ size: fpB.size, quickHash: fpB.quickHash }]);
  expect(stage1).toEqual({ status: "need_hash" });

  // Stage 2 with B's true SHA-256 rejects A (zero false positives).
  const [stage2Mismatch] = await findLocalMatches(workspace.ctx, [
    { size: fpB.size, quickHash: fpB.quickHash, sha256: sha256Of(bytesB) },
  ]);
  expect(stage2Mismatch).toEqual({ status: "missing" });

  // Stage 2 with A's true SHA-256 matches A cleanly.
  const [stage2Match] = await findLocalMatches(workspace.ctx, [
    { size: fpA.size, quickHash: fpA.quickHash, sha256: sha256Of(bytesA) },
  ]);
  expect(stage2Match).toMatchObject({
    status: "matched",
    sha256: sha256Of(bytesA),
    ownedByProject: false,
    inDefaultFolder: true,
  });
});

it("matches existing raw videos across active projects, trashed projects, Scarlet's video folder, enabled folders, ~/Movies, and linked sibling dirs", async () => {
  const { ctx } = workspace;

  // 1. Active project library-stored file (renamed locally, still found by content!).
  const activeProj = ctx.repos.projects.insert(createProject("Active Project"));
  ctx.paths.ensureProject(activeProj.id);
  const bytesActive = makeLargeBytes(101, 400_000);
  const activePath = join(ctx.paths.media(activeProj.id), "med_active.mp4");
  writeFileSync(activePath, bytesActive);
  ctx.repos.projects.putMedia(activeProj.id, {
    id: "med_active", kind: "video", name: "different-name.mp4",
    path: "med_active.mp4", duration: 10, hash: sha256Of(bytesActive),
  }, "ready");

  // 2. Trashed project library-stored file (supports instant back-and-forth moves).
  const trashedProj = ctx.repos.projects.insert(createProject("Old Moved Copy"));
  ctx.paths.ensureProject(trashedProj.id);
  const bytesTrashed = makeLargeBytes(202, 410_000);
  const trashedPath = join(ctx.paths.media(trashedProj.id), "med_trashed.mp4");
  writeFileSync(trashedPath, bytesTrashed);
  ctx.repos.projects.putMedia(trashedProj.id, {
    id: "med_trashed", kind: "video", name: "returned-clip.mp4",
    path: "med_trashed.mp4", duration: 12, hash: sha256Of(bytesTrashed),
  }, "ready");
  ctx.repos.projects.softDelete(trashedProj.id);

  // 3. Enabled extra video folder (found even if renamed), and revoked when disabled.
  const extraDir = join(sandbox, "FootageDrive");
  mkdirSync(extraDir, { recursive: true });
  const bytesExtra = makeLargeBytes(303, 420_000);
  const extraPath = join(extraDir, "renamed-cam.mp4");
  writeFileSync(extraPath, bytesExtra);
  ctx.repos.settings.update({ remoteVideoFolders: [extraDir] });

  // 4. Direct O(1) match in ~/Movies (macOS) / ~/Videos (Linux/Windows) without enabling it as a remote folder.
  const moviesDir = join(homeDir, process.platform === "darwin" ? "Movies" : "Videos");
  mkdirSync(moviesDir, { recursive: true });
  const bytesMovies = makeLargeBytes(404, 430_000);
  writeFileSync(join(moviesDir, "2026-12-03 10-20-30.mp4"), bytesMovies);

  // 5. Direct O(1) sibling match in a directory where Scarlet already has linked media.
  const linkedDir = join(sandbox, "CameraCard");
  mkdirSync(linkedDir, { recursive: true });
  const existingLinked = join(linkedDir, "camA.mp4");
  const siblingFile = join(linkedDir, "camB.mp4");
  writeFileSync(existingLinked, makeLargeBytes(500, 300_000));
  const bytesSibling = makeLargeBytes(505, 440_000);
  writeFileSync(siblingFile, bytesSibling);
  ctx.repos.projects.putMedia(activeProj.id, {
    id: "med_linked", kind: "video", name: "camA.mp4",
    path: existingLinked, storage: "linked", duration: 5,
  }, "ready");

  // Compute sender-side queries from copies placed outside destination roots.
  const senderDir = join(sandbox, "sender");
  mkdirSync(senderDir, { recursive: true });
  const makeQuery = async (name: string, bytes: Buffer) => {
    const file = join(senderDir, name);
    writeFileSync(file, bytes);
    const fp = await quickFingerprint(file);
    return { size: fp.size, quickHash: fp.quickHash, sha256: sha256Of(bytes), name };
  };

  const queries = [
    await makeQuery("sender-active-name.mp4", bytesActive),
    await makeQuery("sender-trashed-name.mp4", bytesTrashed),
    await makeQuery("sender-extra-name.mp4", bytesExtra),
    await makeQuery("2026-12-03 10-20-30.mp4", bytesMovies),
    await makeQuery("camB.mp4", bytesSibling),
  ];

  const results = await findLocalMatches(ctx, queries);
  expect(results[0]).toMatchObject({ status: "matched", ownedByProject: true, sha256: sha256Of(bytesActive) });
  expect(results[1]).toMatchObject({ status: "matched", ownedByProject: true, sha256: sha256Of(bytesTrashed) });
  expect(results[2]).toMatchObject({ status: "matched", ownedByProject: false, sha256: sha256Of(bytesExtra) });
  expect(results[3]).toMatchObject({ status: "matched", ownedByProject: false, sha256: sha256Of(bytesMovies) });
  expect(results[4]).toMatchObject({ status: "matched", ownedByProject: false, sha256: sha256Of(bytesSibling) });

  // Disabling the extra video folder immediately stops matching files inside it.
  ctx.repos.settings.update({ remoteVideoFolders: [] });
  const [afterDisable] = await findLocalMatches(ctx, [queries[2]!]);
  expect(afterDisable).toEqual({ status: "missing" });
});

it("looks up names in the system's own Videos folder and in the one it guessed before", async () => {
  const { ctx } = workspace;
  const guess = process.platform === "darwin" ? "Movies" : "Videos";
  const system = join(homeDir, "Vidéos");
  ctx.options.env![`SCARLET_FOLDER_${guess.toUpperCase()}`] = system;
  const queries = [];
  for (const [i, file] of [join(system, "cam A.mp4"), join(homeDir, guess, "cam B.mp4")].entries()) {
    const bytes = makeLargeBytes(600 + i, 300_000 + i * 4);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    const { size, quickHash } = await quickFingerprint(file);
    queries.push({ size, quickHash, sha256: sha256Of(bytes), name: basename(file) });
  }
  expect((await findLocalMatches(ctx, queries)).map(match => match.status)).toEqual(["matched", "matched"]);
});

it("enforces privacy boundaries: ignores private library files, escaping symlinks, and path-traversal names", async () => {
  const { ctx } = workspace;
  const secretDir = join(sandbox, "secret");
  mkdirSync(secretDir, { recursive: true });
  const secretBytes = makeLargeBytes(777, 320_000);
  const secretFile = join(secretDir, "private.mp4");
  writeFileSync(secretFile, secretBytes);

  // Symlink inside Scarlet's default video folder pointing outside must be ignored.
  const defDir = defaultVideoFolder(ctx);
  mkdirSync(defDir, { recursive: true });
  symlinkSync(secretFile, join(defDir, "escape.mp4"));

  const fp = await quickFingerprint(secretFile);
  const [escapeMatch] = await findLocalMatches(ctx, [
    { size: fp.size, quickHash: fp.quickHash, sha256: sha256Of(secretBytes), name: "../secret/private.mp4" },
  ]);
  expect(escapeMatch).toEqual({ status: "missing" });

  // Private files inside Scarlet's library root (outside projects/*/media/*) must never be matched.
  const privateBytes = Buffer.from("secret-token-fixture-contents");
  const privateInRoot = join(ctx.paths.root, "private-file.dat");
  writeFileSync(privateInRoot, privateBytes);
  const privateFp = await quickFingerprint(privateInRoot);
  const [privateMatch] = await findLocalMatches(ctx, [
    { size: privateFp.size, quickHash: privateFp.quickHash, sha256: sha256Of(privateBytes), name: "private-file.dat" },
  ]);
  expect(privateMatch).toEqual({ status: "missing" });
});

it("matches nested audio but lists only videos, skipping bundles, hidden folders and cycles", async () => {
  const { ctx } = workspace;
  const root = defaultVideoFolder(ctx);
  const nested = join(root, "camera", "day one");
  mkdirSync(nested, { recursive: true });
  const audio = join(nested, "take.wav");
  writeFileSync(audio, "audio");
  writeFileSync(join(nested, "take.mp4"), "video");
  symlinkSync(root, join(nested, "back"), "dir");
  symlinkSync(join(nested, "take.mp4"), join(root, "alias.mp4"));
  for (const ignored of [".hidden", "NODE_MODULES", "Film.FCPBundle"]) {
    const dir = join(root, ignored);
    mkdirSync(dir);
    writeFileSync(join(dir, "ignored.mp4"), "ignored");
  }

  // Files in the root are seen before subfolders. Keep the alias name and list the target only once.
  const videos = await listFolderVideos(ctx, { probeMissing: false });
  expect(videos.map(v => v.name)).toEqual(["alias.mp4"]);
  const query = async (path: string) => {
    const fp = await quickFingerprint(path);
    return { size: fp.size, quickHash: fp.quickHash, sha256: sha256Of(readFileSync(path)) };
  };
  expect(await findLocalMatches(ctx, [
    await query(audio),
    await query(join(root, ".hidden", "ignored.mp4")),
  ])).toMatchObject([{ status: "matched" }, { status: "missing" }]);
});

it("keeps a link to a private library file out of both folder listings and transfer matches", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ remoteVideoFolders: [sandbox] });
  const file = join(ctx.paths.root, "private.mp4");
  writeFileSync(file, "private fixture");
  symlinkSync(file, join(sandbox, "alias.mp4"));
  // The standard video folder also gets a direct lookup by name after the scan.
  symlinkSync(sandbox, join(homeDir, process.platform === "darwin" ? "Movies" : "Videos"), "dir");
  const { size, quickHash } = await quickFingerprint(file);
  const videos = await listFolderVideos(ctx, { probeMissing: false });
  const matches = await findLocalMatches(ctx, [{ name: "alias.mp4", size, quickHash, sha256: sha256Of(readFileSync(file)) }]);
  expect({ videos, matches }).toEqual({ videos: [], matches: [{ status: "missing" }] });
});

it("invalidates cached fingerprints when a local file is modified in place", async () => {
  const { ctx } = workspace;
  const defDir = defaultVideoFolder(ctx);
  mkdirSync(defDir, { recursive: true });
  const file = join(defDir, "recording.mp4");
  const v1 = makeLargeBytes(1, 350_000);
  const v2 = makeLargeBytes(2, 350_000); // exact same byte size, different content!
  writeFileSync(file, v1);

  const fp1 = await inspectLocalFile(ctx, file);
  const sha1 = await computeLocalSha256(ctx, file, fp1);
  expect(sha1).toBe(sha256Of(v1));
  expect(readCachedFingerprint(ctx, fp1.realPath, fp1)?.sha256).toBe(sha1);
  writeFolderVideoMeta(ctx, fp1.realPath, fp1.size, fp1.mtimeMs, { hash: sha1 });

  // Overwrite with same size and bump mtime so stamp changes.
  writeFileSync(file, v2);
  const future = new Date(Date.now() + 5_000);
  utimesSync(file, future, future);

  const fp2 = await inspectLocalFile(ctx, file);
  expect(fp2.quickHash).not.toBe(fp1.quickHash);
  expect(fp2.sha256).toBeUndefined();
  const sha2 = await computeLocalSha256(ctx, file, fp2);
  expect(sha2).toBe(sha256Of(v2));
});

it("doesn't cache a full hash if the source changes or the sender cancels during a read", async () => {
  const { ctx } = workspace;
  const file = join(sandbox, "recording.mp4");
  writeFileSync(file, makeLargeBytes(7));
  const original = await inspectLocalFile(ctx, file);
  await expect(computeLocalSha256(ctx, file, original, {
    beforeChunk: async () => {
      const later = new Date(original.mtimeMs + 5_000);
      utimesSync(file, later, later);
    },
  })).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, original.realPath, original)?.sha256).toBeUndefined();

  const current = await inspectLocalFile(ctx, file);
  const stop = new AbortController();
  await expect(computeLocalSha256(ctx, file, current, {
    signal: stop.signal,
    beforeChunk: async () => stop.abort(),
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(readCachedFingerprint(ctx, current.realPath, current)?.sha256).toBeUndefined();
});

it("never lets an enabled parent folder override the library control-file denylist for linked rows", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ remoteVideoFolders: [sandbox] });
  const proj = ctx.repos.projects.insert(createProject("Linked Guard"));
  const tokenFile = join(ctx.paths.root, "access-token");
  const bytes = Buffer.from("secret-access-token-bytes");
  writeFileSync(tokenFile, bytes);
  ctx.repos.projects.putMedia(proj.id, {
    id: "med_token", kind: "video", name: "access-token",
    path: tokenFile, storage: "linked", duration: 1,
  }, "ready");
  const { size, quickHash } = await quickFingerprint(tokenFile);
  expect(await findLocalMatches(ctx, [{ size, quickHash, sha256: sha256Of(bytes) }])).toEqual([{ status: "missing" }]);
});

it("detects grown, shrunk, and changed files and preserves abort reasons without beforeChunk", async () => {
  const { ctx } = workspace;

  const empty = join(sandbox, "empty.mp4");
  writeFileSync(empty, "");
  const emptyFp = await inspectLocalFile(ctx, empty);
  expect(await computeLocalSha256(ctx, empty, emptyFp)).toBe(sha256Of(Buffer.alloc(0)));

  // Small file: grown, shrunk (including to 0), and same-size timestamp change.
  const small = join(sandbox, "small.mp4");
  writeFileSync(small, "abcdef");
  const smallGrew = await inspectLocalFile(ctx, small);
  appendFileSync(small, "ghij");
  await expect(computeLocalSha256(ctx, small, smallGrew)).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, smallGrew.realPath, smallGrew)?.sha256).toBeUndefined();

  const smallShrunk = await inspectLocalFile(ctx, small);
  truncateSync(small, 0);
  await expect(computeLocalSha256(ctx, small, smallShrunk)).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, smallShrunk.realPath, smallShrunk)?.sha256).toBeUndefined();

  writeFileSync(small, "123456");
  const smallChanged = await inspectLocalFile(ctx, small);
  const later = new Date(smallChanged.mtimeMs + 5_000);
  utimesSync(small, later, later);
  await expect(computeLocalSha256(ctx, small, smallChanged)).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, smallChanged.realPath, smallChanged)?.sha256).toBeUndefined();

  // Large sparse file (>= 64 MiB): worker path hashes exact size and catches growth and shrinkage.
  const large = join(sandbox, "large.mp4");
  const baseSize = 64 * 1024 * 1024 + 123;
  writeFileSync(large, "");
  truncateSync(large, baseSize);
  const zeroHash = createHash("sha256");
  const zeroBlock = Buffer.alloc(4 * 1024 * 1024);
  for (let left = baseSize; left > 0; left -= zeroBlock.length) zeroHash.update(zeroBlock.subarray(0, Math.min(left, zeroBlock.length)));
  const largeFp = await inspectLocalFile(ctx, large);
  expect(await computeLocalSha256(ctx, large, largeFp)).toBe(zeroHash.digest("hex"));

  truncateSync(large, 64 * 1024 * 1024);
  const largeGrew = await inspectLocalFile(ctx, large);
  truncateSync(large, 128 * 1024 * 1024);
  await expect(computeLocalSha256(ctx, large, largeGrew)).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, largeGrew.realPath, largeGrew)?.sha256).toBeUndefined();

  truncateSync(large, baseSize);
  const largeShrunk = await inspectLocalFile(ctx, large);
  truncateSync(large, baseSize - 1);
  await expect(computeLocalSha256(ctx, large, largeShrunk)).rejects.toMatchObject({ code: "file_changed" });
  expect(readCachedFingerprint(ctx, largeShrunk.realPath, largeShrunk)?.sha256).toBeUndefined();

  // Custom signal.reason wins over file_changed when aborted, including mid-read on a large file.
  const reason = new Error("caller aborted");
  truncateSync(large, 128 * 1024 * 1024);
  const pre = new AbortController();
  pre.abort(reason);
  await expect(computeLocalSha256(ctx, large, largeGrew, { signal: pre.signal })).rejects.toBe(reason);

  const huge = join(sandbox, "huge.mp4");
  writeFileSync(huge, "");
  truncateSync(huge, 2 * 1024 ** 3);
  const hugeFp = await inspectLocalFile(ctx, huge);
  const mid = new AbortController();
  const timer = setTimeout(() => mid.abort(reason), 20);
  try {
    await expect(computeLocalSha256(ctx, huge, hugeFp, { signal: mid.signal })).rejects.toBe(reason);
  } finally {
    clearTimeout(timer);
  }
  expect(readCachedFingerprint(ctx, hugeFp.realPath, hugeFp)?.sha256).toBeUndefined();
});
