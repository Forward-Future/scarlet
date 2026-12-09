import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { graphicFileStamp, resolveMediaFileAsync, seekableGraphicsSupported } from "@scarlet/render";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { Db } from "../db.js";
import { storeVersion } from "./timeline.js";
import { editorFirst } from "./editorFirst.js";
import * as disk from "./diskSpace.js";
import { keepGraphicsReady, warmProjectGraphics } from "./graphicArchive.js";
import { archiveStoredGraphics } from "./graphicStorage.js";

const bytes = Buffer.alloc(1024 * 1024 + 1, 17);
const hash = createHash("sha256").update(bytes).digest("hex");
const old = "2025-01-01T00:00:00.000Z";
let root: string, project: string, app: ScarletApp, path: string, archive: string;
const id = "med_title";
function add(movie: string) {
  const { ctx } = app;
  writeFileSync(join(ctx.paths.media(project), movie + ".mov"), bytes);
  ctx.repos.projects.putMedia(project, { id: movie, name: "Title", path: movie + ".mov", kind: "graphic",
    duration: 1, hash, provenance: { by: "agent" }, graphic: { source: "graphics/gfx_title/index.html" } }, "ready");
}
function age() {
  app.ctx.db.prepare("UPDATE projects SET updated_at=? WHERE id=?").run(old, project);
}

describe.skipIf(!seekableGraphicsSupported())("library graphic storage", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "scarlet-archive-"));
    app = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
    const { ctx } = app;
    project = ctx.repos.projects.insert(createProject("Titles")).id;
    ctx.paths.ensureProject(project);
    path = join(ctx.paths.media(project), id + ".mov");
    archive = path + ".zst";
    add(id);
    vi.spyOn(disk, "freeDiskBytes").mockResolvedValue(100 * 1024 ** 3);
    vi.spyOn(editorFirst, "editorActive").mockReturnValue(false);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.ctx.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("packs a closed archived project, warms just its current edit and restores old edits byte for byte", async () => {
    const { ctx } = app;
    add("med_past");
    const past = join(ctx.paths.media(project), "med_past.mov");
    const first = emptyTimeline(project);
    first.tracks[0]!.clips.push(makeMediaClip("med_past", 0, 1, 0));
    const prev = storeVersion(ctx, project, first, { parent: null });
    const next = emptyTimeline(project);
    next.tracks[0]!.clips.push(makeMediaClip(id, 0, 1, 0));
    const head = storeVersion(ctx, project, next, { parent: prev.version });
    ctx.db.prepare("UPDATE projects SET head=?,archived=1 WHERE id=?").run(head.version, project);
    age();
    const meta = () => ["projects", "media", "timeline_versions"].map(table => ctx.db.prepare("SELECT * FROM " + table).all());
    const before = meta();
    const original = statSync(path);
    expect(await archiveStoredGraphics(ctx)).toBe(2);
    expect(existsSync(path)).toBe(false);
    expect(statSync(archive).size).toBeLessThan(bytes.length);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(meta()).toEqual(before);
    const asset = ctx.repos.projects.getMedia(id)!;
    expect(graphicFileStamp(path, asset, undefined)?.ino).toBe(original.ino);
    const headers = { Authorization: "Bearer " + accessToken(ctx) };
    const response = await app.app.request("/api/projects/" + project + "?view=workspace", { headers });
    expect(response.status).toBe(200);
    await Promise.allSettled([...ctx.pending]);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(graphicFileStamp(path, asset, statSync(path))?.ctimeMs).toBe(original.ctimeMs);
    expect(existsSync(past)).toBe(false);
    expect(existsSync(past + ".zst")).toBe(true);
    const earlier = ctx.repos.projects.getMedia("med_past")!;
    const reads = await Promise.all(Array.from({ length: 4 }, () => resolveMediaFileAsync(ctx.paths.media(project), earlier)));
    expect(new Set(reads).size).toBe(1);
    expect(readFileSync(past).equals(bytes)).toBe(true);
    expect(existsSync(past + ".zst")).toBe(false);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(meta()).toEqual(before);
  });

  it("skips a previously checked movie before inspecting its project again, until its hash changes", async () => {
    const { ctx } = app;
    age();
    const skipped = new Map([[id, hash]]);
    const pending = vi.spyOn(ctx, "projectWorkPending");
    expect(await archiveStoredGraphics(ctx, skipped)).toBe(0);
    expect(pending).not.toHaveBeenCalled();
    skipped.set(id, "previous hash");
    expect(await archiveStoredGraphics(ctx, skipped)).toBe(1);
    expect(existsSync(archive)).toBe(true);
  });

  it("keeps recent, paused, playing, shared, modified and low-space files in place", async () => {
    const { ctx } = app;
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    age();
    vi.mocked(editorFirst.editorActive).mockReturnValueOnce(true);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    ctx.db.prepare("UPDATE projects SET media_paused=1 WHERE id=?").run(project);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    ctx.db.prepare("UPDATE projects SET media_paused=0 WHERE id=?").run(project);
    linkSync(path, path + ".copy");
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    unlinkSync(path + ".copy");
    vi.mocked(disk.freeDiskBytes).mockResolvedValueOnce(1);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    const changed = Buffer.from(bytes);
    changed[42] = 0;
    writeFileSync(path, changed);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(path).equals(changed)).toBe(true);
  });

  it("rechecks after another engine opens the project and never replaces a conflicting archive", async () => {
    const { ctx } = app;
    age();
    writeFileSync(archive, "not ours");
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(readFileSync(archive, "utf8")).toBe("not ours");
    unlinkSync(archive);
    const db = new Db(ctx.paths.db);
    try {
      vi.mocked(disk.freeDiskBytes).mockImplementationOnce(async () => {
        keepGraphicsReady({ ...ctx, db }, project);
        return 100 * 1024 ** 3;
      });
      expect(await archiveStoredGraphics(ctx)).toBe(0);
      expect(readFileSync(path).equals(bytes)).toBe(true);
    } finally { db.close(); }
  });

  it("reserves a missing archive path that belongs to another asset", async () => {
    const { ctx } = app;
    age();
    ctx.repos.projects.putMedia(project, { id: "med_other", name: "File", path: id + ".mov.zst", kind: "video" }, "ready");
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it("prepares just the exported timeline, even if a separate older graphic is unavailable", async () => {
    const { ctx } = app;
    add("med_past");
    const cut = emptyTimeline(project);
    cut.tracks[0]!.clips.push(makeMediaClip(id, 0, 1, 0));
    const head = storeVersion(ctx, project, cut, { parent: null });
    ctx.db.prepare("UPDATE projects SET head=? WHERE id=?").run(head.version, project);
    age();
    expect(await archiveStoredGraphics(ctx)).toBe(2);
    const past = join(ctx.paths.media(project), "med_past.mov.zst");
    writeFileSync(past, "unavailable");
    const response = await app.app.request("/api/projects/" + project + "/versions/head/export.otio",
      { headers: { Authorization: "Bearer " + accessToken(ctx) } });
    expect(response.status).toBe(200);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readFileSync(past, "utf8")).toBe("unavailable");
    ctx.db.exec("DELETE FROM graphic_activity");
    expect(await archiveStoredGraphics(ctx)).toBe(0);
  });

  it("retains a damaged archive and never publishes a partial movie", async () => {
    const { ctx } = app;
    age();
    expect(await archiveStoredGraphics(ctx)).toBe(1);
    const damaged = readFileSync(archive);
    damaged[9] = damaged[9]! ^ 1;
    writeFileSync(archive, damaged);
    await expect(warmProjectGraphics(ctx, project)).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(archive)).toEqual(damaged);
  });

  it("leaves paths exported as external editing references available indefinitely", async () => {
    const { ctx } = app;
    age();
    ctx.db.prepare("INSERT INTO activity(id,project_id,type,json,created_at) VALUES (?,?,?,?,?)")
      .run("act_out", project, "export.completed", JSON.stringify({ data: { format: "otio" } }), old);
    expect(await archiveStoredGraphics(ctx)).toBe(0);
    expect(existsSync(path)).toBe(true);
  });
});
