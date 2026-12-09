import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openSeekableGraphic, packSeekableGraphic, seekableGraphicsSupported } from "@scarlet/render";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { servePackedGraphic } from "./files.js";

describe.skipIf(!seekableGraphicsSupported())("packed original media", () => {
  let root: string, original: string, archive: string, project: string, hash: string, app: ScarletApp;
  const id = "med_title", block = 4 * 1024 * 1024, size = block + 19;
  const get = (part: string, range?: string, method = "GET", media = id) =>
    app.app.request(`/api/media/${media}/${part}`, {
      method, headers: { Authorization: "Bearer " + accessToken(app.ctx), ...(range && { Range: range }) },
    });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "scarlet-range-"));
    app = createApp({ dataDir: root, skillsSeedDir: join(root, "seed"), env: {}, log() {} });
    const { ctx } = app;
    project = ctx.repos.projects.insert(createProject("Titles")).id;
    ctx.paths.ensureProject(project);
    original = join(ctx.paths.media(project), id + ".mov");
    archive = original + ".zst";
    const data = Buffer.alloc(size, 1);
    data.fill(2, block);
    hash = createHash("sha256").update(data).digest("hex");
    await writeFile(original, data);
    expect(await packSeekableGraphic(original, archive, { sourceHash: hash })).toBeDefined();
    await unlink(original);
    ctx.repos.projects.putMedia(project, { id, name: "Title", path: id + ".mov", hash, kind: "graphic",
      provenance: { by: "agent" }, graphic: { source: "graphics/gfx_title/index.html" } }, "ready");
  });
  afterAll(async () => {
    await app.ctx.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["file", "proxy"])("serves %s as a seekable QuickTime movie without restoring it", async part => {
    const head = await get(part, undefined, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe(String(size));
    expect(head.body).toBeNull();
    const cross = await get(part, `bytes=${block - 2}-${block + 1}`);
    expect(cross.status).toBe(206);
    expect(cross.headers.get("Accept-Ranges")).toBe("bytes");
    expect(cross.headers.get("Content-Type")).toBe("video/quicktime");
    expect(cross.headers.get("Content-Length")).toBe("4");
    expect(cross.headers.get("Content-Range")).toBe(`bytes ${block - 2}-${block + 1}/${size}`);
    expect(cross.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(cross.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(Buffer.from(await cross.arrayBuffer())).toEqual(Buffer.from([1, 1, 2, 2]));
    const tail = await get(part, "bytes=-2");
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(Buffer.from([2, 2]));
    const invalid = await get(part, `bytes=${size}-`);
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe(`bytes */${size}`);
    expect(invalid.body).toBeNull();
    expect((await get(part + "?fmp4=1")).status).toBe(415);
    const whole = await get(part);
    expect(whole.status).toBe(200);
    expect(createHash("sha256").update(Buffer.from(await whole.arrayBuffer())).digest("hex")).toBe(hash);
    expect(existsSync(original)).toBe(false);
    expect(existsSync(archive)).toBe(true);
  });

  it("prefers an already restored original, and never serves an archive for user media", async () => {
    await writeFile(original, "current");
    try { expect(await (await get("file")).text()).toBe("current"); }
    finally { await unlink(original); }
    const other = "med_user";
    app.ctx.repos.projects.putMedia(project, { id: other, name: "Imported", path: other + ".mov", hash, kind: "graphic" }, "ready");
    const untrusted = join(app.ctx.paths.media(project), other + ".mov.zst");
    await rename(archive, untrusted);
    try { expect((await get("file", undefined, "GET", other)).status).toBe(404); }
    finally { await rename(untrusted, archive); }
  });

  it.skipIf(process.platform === "win32")("does not follow a packed movie symlink", async () => {
    const elsewhere = join(root, "outside.zst");
    await rename(archive, elsewhere);
    try {
      await symlink(elsewhere, archive);
      expect((await get("file")).status).toBe(404);
    } finally {
      await rm(archive, { force: true });
      await rename(elsewhere, archive);
    }
  });

  it.each(["head", "invalid", "abort", "cancel", "finish"])("closes the open file on %s", async action => {
    const graphic = await openSeekableGraphic(archive);
    const close = vi.spyOn(graphic, "close");
    const abort = new AbortController();
    const req = new Request("http://engine.test/file", {
      signal: abort.signal, method: action === "head" ? "HEAD" : "GET",
      headers: action === "invalid" ? { Range: "bytes=2-1" } : {},
    });
    const response = await servePackedGraphic(req, graphic);
    if (action === "abort") abort.abort();
    if (action === "cancel") await response.body!.cancel();
    if (action === "finish") await response.arrayBuffer();
    await expect.poll(() => close.mock.calls.length).toBe(1);
    await close.mock.results[0]!.value;
  });
});
