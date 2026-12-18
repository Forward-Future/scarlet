import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { resolveGoogleDriveFile, searchGoogleDrive, type ResolvedGoogleDriveFile } from "./googleDrive.js";
import * as auth from "./googleDriveAuth.js";
import { ingestMedia } from "./ingest.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
const bytes = Buffer.from("an original from Drive");
const sha256Checksum = createHash("sha256").update(bytes).digest("hex");
const md5Checksum = createHash("md5").update(bytes).digest("hex");
const file = { id: "drive-123_456", name: "A camera.mp4", size: bytes.length, resourceKey: "0-ab_cd" };
const raw = { ...file, size: String(bytes.length), mimeType: "video/mp4", capabilities: { canDownload: true } };
const resolved = { ...file, sha256Checksum };
const api = "https://www.googleapis.com/drive/v3/files";
const request = vi.fn<typeof fetch>();
const token = vi.fn<typeof auth.googleDriveToken>();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-drive-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  workspace.ctx.speakers.beside = false;
  project = workspace.ctx.repos.projects.insert(createProject("Test"));
  vi.spyOn(workspace.ctx.render, "probeMedia").mockResolvedValue({ duration: 0, hasAudio: false, kind: "image" });
  token.mockReset().mockImplementation(async (_ctx, refresh) => refresh ? "refreshed" : "first");
  vi.spyOn(auth, "googleDriveToken").mockImplementation(token);
  request.mockReset().mockRejectedValue(new Error("Unexpected Google request"));
  vi.stubGlobal("fetch", request);
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const media = () => workspace.ctx.paths.media(project.id);
const stored = () => readdirSync(media());
const partial = (id: string) => join(media(), `.drive-${id}.part`);
const headers = (index: number) => new Headers(request.mock.calls[index]![1]!.headers);
const url = (index: number) => new URL(String(request.mock.calls[index]![0]));
async function ingest(options: {
  item?: ResolvedGoogleDriveFile; importId?: string; signal?: AbortSignal; onProgress?: (received: number) => void;
} = {}) {
  const ctx = workspace.ctx;
  return ingestMedia(ctx, project, {
    type: "google-drive", file: options.item ?? resolved, importId: options.importId ?? randomUUID(),
    signal: options.signal ?? new AbortController().signal, onProgress: options.onProgress ?? (() => {}),
  }, { transcription: await importTranscriptionPolicy(ctx) });
}

it("lists recent media across shared drives, escapes search terms and passes the page token intact", async () => {
  request.mockResolvedValueOnce(Response.json({ files: [
    raw, { ...raw, id: "disabled", capabilities: { canDownload: false } }, { ...raw, id: "private", capabilities: {} },
    { ...raw, id: "trashed", trashed: true }, { ...raw, id: "doc", mimeType: "application/pdf" },
    { ...raw, id: "none", size: "0" }, { ...raw, id: "sound", mimeType: "audio/wav" }, { ...raw, id: "still", mimeType: "image/png" },
  ], nextPageToken: "z/+==" })).mockResolvedValueOnce(Response.json({ files: [] }));
  expect(await searchGoogleDrive(workspace.ctx, {})).toEqual({
    files: [file, { ...file, id: "sound" }, { ...file, id: "still" }], nextPageToken: "z/+==",
  });
  expect(url(0).origin + url(0).pathname).toBe(api);
  expect(Object.fromEntries(url(0).searchParams)).toMatchObject({
    orderBy: "recency desc", supportsAllDrives: "true", includeItemsFromAllDrives: "true", corpora: "allDrives",
  });
  expect(url(0).searchParams.get("q")).not.toContain("name contains");
  await searchGoogleDrive(workspace.ctx, { query: "Matt's \\ clip", pageToken: "z/+==" });
  expect(url(1).searchParams.get("q")).toContain("name contains 'Matt\\'s \\\\ clip'");
  expect(url(1).searchParams.get("pageToken")).toBe("z/+==");
});

it.each(["file/d/drive-123_456/view?usp=sharing", "open?id=drive-123_456", "uc?export=download&id=drive-123_456"])(
  "resolves an individual link via the fixed API and forwards its resource key (%s)", async path => {
    request.mockResolvedValueOnce(Response.json({ ...raw, resourceKey: undefined, sha256Checksum }));
    const query = `https://drive.google.com/${path}&resourcekey=${file.resourceKey}`;
    expect(await searchGoogleDrive(workspace.ctx, { query })).toEqual({ files: [file] });
    expect(url(0).origin + url(0).pathname).toBe(api + "/" + raw.id);
    expect(url(0).searchParams.get("supportsAllDrives")).toBe("true");
    expect(headers(0).get("X-Goog-Drive-Resource-Keys")).toBe(file.id + "/" + file.resourceKey);
    expect(headers(0).get("Authorization")).toBe("Bearer first");
  },
);

it("rejects deceptive hosts, folder links, path traversal and header injection before touching credentials", async () => {
  for (const query of ["https://drive.google.com.evil.test/file/d/x", "https://example.test/open?id=x", "https://drive.google.com/drive/folders/x",
    "https://drive.google.com/open?id=..%2Fx", "https://drive.google.com/open?id=abc&resourcekey=x%0Ay"]) {
    await expect(searchGoogleDrive(workspace.ctx, { query })).rejects.toMatchObject({ code: "drive_invalid_link" });
  }
  await expect(resolveGoogleDriveFile(workspace.ctx, { id: "../other" })).rejects.toMatchObject({ code: "drive_invalid_link" });
  expect(token).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("refreshes once on expiry, never follows a credential-bearing redirect, and rechecks download permissions", async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(Response.json({ ...raw, sha256Checksum }));
  expect(await resolveGoogleDriveFile(workspace.ctx, file)).toEqual(resolved);
  expect(headers(1).get("Authorization")).toBe("Bearer refreshed");
  expect(token.mock.calls.map(call => call[1])).toEqual([false, true]);
  request.mockResolvedValueOnce(Response.redirect("https://example.test/drive"));
  await expect(resolveGoogleDriveFile(workspace.ctx, file)).rejects.toMatchObject({ code: "drive_request_failed" });
  expect(request.mock.calls[2]![1]?.redirect).toBe("manual");
  request.mockResolvedValueOnce(Response.json({ ...raw, capabilities: { canDownload: false } }));
  await expect(resolveGoogleDriveFile(workspace.ctx, file)).rejects.toMatchObject({ code: "drive_file_unavailable" });
  expect(request).toHaveBeenCalledTimes(4);
});

it("turns Google permission and quota errors into safe, distinct messages", async () => {
  request.mockResolvedValueOnce(Response.json({ error: { message: "private", errors: [{ reason: "downloadQuotaExceeded" }] } }, { status: 403 }));
  await expect(resolveGoogleDriveFile(workspace.ctx, file)).rejects.toMatchObject({ code: "drive_quota", message: expect.not.stringContaining("private") });
  request.mockResolvedValueOnce(new Response("private", { status: 404 }));
  await expect(resolveGoogleDriveFile(workspace.ctx, file)).rejects.toMatchObject({ code: "drive_file_unavailable", message: expect.not.stringContaining("private") });
});

it("streams the original into the project with Drive's name, verifies the bytes and reports progress", async () => {
  request.mockResolvedValueOnce(new Response(bytes));
  const onProgress = vi.fn();
  const result = await ingest({ onProgress });
  expect(result).toMatchObject({ name: file.name, hash: sha256Checksum });
  expect(stored()).toEqual([result.path]);
  expect(readFileSync(join(media(), result.path))).toEqual(bytes);
  expect(url(0).searchParams.get("alt")).toBe("media");
  expect(headers(0).get("X-Goog-Drive-Resource-Keys")).toBe(file.id + "/" + file.resourceKey);
  expect(onProgress).toHaveBeenCalledWith(0);
  expect(onProgress).toHaveBeenLastCalledWith(bytes.length);
});

it.each([{ sha256Checksum }, { md5Checksum }])("resumes the original and verifies the entire file against %j", async checksum => {
  const importId = randomUUID();
  workspace.ctx.paths.ensureProject(project.id);
  writeFileSync(partial(importId), bytes.subarray(0, 4));
  request.mockResolvedValueOnce(new Response(bytes.subarray(4), { status: 206, headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` } }));
  const result = await ingest({ importId, item: { ...file, ...checksum } });
  expect(headers(0).get("Range")).toBe("bytes=4-");
  expect(result.hash).toBe(sha256Checksum);
  expect(readFileSync(join(media(), result.path))).toEqual(bytes);
  expect(stored()).toEqual([result.path]);
});

it("starts over when a range request returns a full response", async () => {
  const importId = randomUUID();
  workspace.ctx.paths.ensureProject(project.id);
  writeFileSync(partial(importId), "old");
  request.mockResolvedValueOnce(new Response(bytes));
  const result = await ingest({ importId });
  expect(headers(0).get("Range")).toBe("bytes=3-");
  expect(readFileSync(join(media(), result.path))).toEqual(bytes);
});

it("rejects a mismatched range even without a Content-Length header", async () => {
  const importId = randomUUID();
  workspace.ctx.paths.ensureProject(project.id);
  writeFileSync(partial(importId), "old");
  request.mockResolvedValueOnce(new Response(bytes.subarray(4), { status: 206, headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` } }));
  await expect(ingest({ importId })).rejects.toMatchObject({ code: "drive_file_changed" });
  expect(stored()).toEqual([]);
  expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
});

it.each(["sha256", "md5", "overrun", "too large", "no space"])("refuses %s before saving media, even with no Content-Length", async cause => {
  if (cause === "too large") workspace.ctx.options.env!.SCARLET_URL_IMPORT_MAX_BYTES = "10";
  if (cause === "no space") workspace.ctx.options.env!.SCARLET_URL_IMPORT_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
  const item = cause === "md5" ? { ...file, md5Checksum: "0".repeat(32) } :
    cause === "sha256" ? { ...file, sha256Checksum: "0".repeat(64) } : resolved;
  request.mockResolvedValueOnce(new Response(cause === "overrun" ? Buffer.concat([bytes, bytes]) : bytes));
  const code = cause === "too large" ? "download_too_large" : cause === "no space" ? "insufficient_space" : "drive_file_changed";
  await expect(ingest({ item })).rejects.toMatchObject({ code });
  expect(stored()).toEqual([]);
  expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
});

it("retries an interrupted response from its last saved byte and rechecks the checksum", async () => {
  request.mockResolvedValueOnce(new Response(bytes.subarray(0, 4)))
    .mockResolvedValueOnce(new Response(bytes.subarray(4), { status: 206, headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` } }));
  const result = await ingest();
  expect(headers(1).get("Range")).toBe("bytes=4-");
  expect(readFileSync(join(media(), result.path))).toEqual(bytes);
});

it("carries on from its last saved byte when Google stops sending part-way", async () => {
  // What fetch throws once a response has been silent for five minutes.
  const stalled = new TypeError("terminated", { cause: Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" }) });
  const importId = randomUUID();
  request.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes.subarray(0, 4)); },
    async pull(controller) {
      await vi.waitFor(() => expect(readFileSync(partial(importId))).toEqual(bytes.subarray(0, 4)));
      controller.error(stalled);
    },
  }, { highWaterMark: 0 }))).mockResolvedValueOnce(new Response(bytes.subarray(4), { status: 206, headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` } }));
  const result = await ingest({ importId });
  expect(headers(1).get("Range")).toBe("bytes=4-");
  expect(readFileSync(join(media(), result.path))).toEqual(bytes);
});

it("cancels during a live download without publishing incomplete media", async () => {
  const stop = new AbortController();
  request.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 4));
      init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason), { once: true });
    },
  })));
  const importId = randomUUID();
  const download = ingest({ importId, signal: stop.signal });
  await vi.waitFor(() => expect(readFileSync(partial(importId))).toEqual(bytes.subarray(0, 4)));
  stop.abort();
  await expect(download).rejects.toMatchObject({ code: "download_cancelled" });
  expect(stored()).toEqual([`.drive-${importId}.part`]);
  expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
});
