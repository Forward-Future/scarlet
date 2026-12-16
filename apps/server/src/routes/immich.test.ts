import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_HEADER, type ImmichReview } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";

let extraMount = "";
let app: ScarletApp, root: string, localFolder: string, project: string, sessionId: string;
// Exercise the real resolver against a synthetic OS mount table, never the developer’s machine.
vi.mock("../services/immichMounts.js", async original => {
  const mounts = await original<typeof import("../services/immichMounts.js")>();
  const table = async () => ({ platform: "darwin" as const, text: "//fixture/library on " + localFolder + " (smbfs, nodev)" + extraMount });
  return {
    suggestImmichMounts: (clips: import("../services/immichClient.js").ImmichVideo[], root: string) => mounts.suggestImmichMounts(clips, root, table),
    approveImmichMount: (mount: import("../services/immichMounts.js").ImmichMount, root: string) => mounts.approveImmichMount(mount, root, table),
    reuseImmichMount: (drive: import("../services/immichOriginal.js").ImmichFolder, mount: import("../services/immichMounts.js").ImmichMount, root: string) => mounts.reuseImmichMount(drive, mount, root, table),
  };
});

const apiKey = "test-only-credential";
const serverUrl = "https://photos.example.test";
const request = vi.fn<typeof fetch>();
const logs: string[] = [];
const path = (camera = "one") => join(localFolder, camera, "take.mp4");
const media = () => app.ctx.repos.projects.listMedia(project);
function clip(id = "one") {
  return { id, type: "VIDEO", originalFileName: "take.mp4", originalPath: "/data/library/" + id + "/take.mp4",
    checksum: createHash("sha1").update(readFileSync(path(id))).digest("base64"), duration: 1000 };
}
const page = (items: object[]) => Response.json({ assets: { items, nextCursor: null } });

beforeEach(async () => {
  extraMount = "";
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-immich-")));
  localFolder = join(root, "originals");
  mkdirSync(join(localFolder, "one"), { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x96:d=1", "-c:v", "libx264", "-y", path()]);
  logs.length = 0;
  app = createApp({ dataDir: join(root, "library"), skillsSeedDir: join(root, "empty"), env: {}, log: line => logs.push(line) });
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  project = app.ctx.repos.projects.insert(createProject("Trip")).id;
  request.mockReset().mockRejectedValue(new Error("Unexpected request"));
  vi.stubGlobal("fetch", request);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function call(action: string, body?: unknown, token = editorToken(app.ctx), headers = {}) {
  return app.app.request(`/api/immich/${action}`, {
    method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
  });
}
async function ok(action: string, body: unknown) {
  const response = await call(action, body);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}
const setup = () => ({ serverUrl, apiKey });
async function connect() {
  request.mockResolvedValueOnce(Response.json([{ id: "shared", albumName: "Trip" }]));
  const result = await ok("connect", setup()) as { connection: { sessionId: string } };
  expect(JSON.stringify(result)).not.toContain(apiKey);
  sessionId = result.connection.sessionId;
}
async function review(items: object[], allow = true) {
  request.mockResolvedValueOnce(page(items));
  let result = await ok("album", { sessionId, albumId: "shared", projectId: project }) as ImmichReview;
  if (allow && result.mounts.length) {
    result = await ok("approve", { sessionId, snapshotId: result.snapshotId, mountId: result.mounts[0]!.id }) as ImmichReview;
  }
  expect(JSON.stringify(result)).not.toMatch(/\/data\/library|originalPath|checksum|test-only-credential/);
  const selection = (assetId = "one") => ({ sessionId, projectId: project, snapshotId: result.snapshotId, assetId });
  return { ...result, selection };
}

it("limits every action to the local native editor and keeps the library separate", async () => {
  publishDesktopSession(app.ctx, 41001);
  const desktop = JSON.parse(readFileSync(join(root, "library", "desktop-session.json"), "utf8")).token;
  for (const [token, headers] of [[desktop, {}], [accessToken(app.ctx), {}],
    [editorToken(app.ctx), { "x-scarlet-peer": "1" }], [editorToken(app.ctx), { [TASK_HEADER]: "task" }]] as const) {
    for (const action of ["status", "connect", "album", "approve", "preview", "import", "disconnect"]) {
      expect((await call(action, action === "status" ? undefined : {}, token, headers)).status).toBe(403);
    }
  }
  expect((await app.app.request(`/api/immich/status?token=${editorToken(app.ctx)}`)).status).toBe(403);
  for (const folder of [root, join(root, "library")]) {
    expect((await call("connect", { ...setup(), localFolder: folder })).status).toBe(400);
  }
  expect(request).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("links exactly the reviewed original once, even with copy storage and concurrent retries", async () => {
  const before = readFileSync(path());
  const head = app.ctx.repos.projects.header(project)!.head;
  await connect();
  const { selection, videos } = await review([clip()]);
  expect(videos).toMatchObject([{ status: "ready", size: before.byteLength }]);
  const add = () => ok("import", selection());
  const result = await Promise.all([add(), add()]);
  expect(result).toEqual(expect.arrayContaining([{ status: "added" }, { status: "existing" }]));
  expect(await add()).toEqual({ status: "existing" });
  await vi.waitFor(() => expect(media()).toMatchObject([{
    path: path(), storage: "linked", status: "ready", width: 64, height: 96,
    hash: createHash("sha256").update(before).digest("hex"),
  }]));
  expect(readdirSync(app.ctx.paths.media(project)).filter(name => name.endsWith(".mp4"))).toEqual([]);
  expect(app.ctx.settings().mediaStorage).toBe("copy");
  expect(app.ctx.repos.projects.header(project)!.head).toBe(head);
  expect(readFileSync(path())).toEqual(before);
  expect(request).toHaveBeenCalledTimes(2);
  expect((await review([clip()])).videos[0]?.status).toBe("existing");
  await ok("disconnect", { sessionId });
  expect(await ok("status", undefined)).toEqual({ connection: null });
  expect((await call("album", { sessionId, albumId: "shared" })).status).toBe(409);
  expect(request).toHaveBeenCalledTimes(3);
  await connect();
  expect((await review([])).videos).toEqual([]);
  expect(media()).toHaveLength(1);
  expect(JSON.stringify(media()) + logs.join(" ")).not.toMatch(/test-only-credential|photos\.example\.test|\/data\/library/);
  writeFileSync(path(), "a replacement");
  expect((await review([clip()])).videos[0]?.status).toBe("unavailable");
});

it.skipIf(process.platform === "win32")("recognizes a manual link, distinguishes namesakes and checks the content before probing", async () => {
  mkdirSync(join(localFolder, "two"));
  await ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=96x64:d=1", "-color_trc", "arib-std-b67", "-c:v", "libx264", "-y", path("two")]);
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  const manual = await app.app.request(`/api/projects/${project}/media/import`, { method: "POST",
    headers: { Authorization: "Bearer " + editorToken(app.ctx), "Content-Type": "application/json" }, body: JSON.stringify({ path: path() }) });
  expect(manual.status).toBe(201);
  await vi.waitFor(() => expect(media()[0]?.fingerprintStamp).toBeDefined());
  await connect();
  const second = clip("two");
  const { selection, videos } = await review([clip(), { ...second, checksum: clip().checksum }]);
  expect(videos.map(v => v.status)).toEqual(["existing", "ready"]);
  const probe = vi.spyOn(app.ctx.render, "probeMedia");
  expect(await ok("import", selection("two"))).toMatchObject({ status: "unavailable" });
  expect(probe).not.toHaveBeenCalled();
  const next = await review([clip(), second]);
  expect(await ok("import", next.selection("two"))).toEqual({ status: "added" });
  expect(media().map(m => m.path).sort()).toEqual([path(), path("two")]);
});

it.skipIf(process.platform === "win32")("requires a fresh selection after a missing mount, new arrival or refresh, and rejects injected paths", async () => {
  await connect();
  expect((await call("album", { sessionId, albumId: "private" })).status).toBe(403);
  const original = clip();
  renameSync(path(), path() + ".away");
  const first = await review([original]);
  expect(first.videos[0]?.status).toBe("unavailable");
  renameSync(path() + ".away", path());
  expect((await call("import", first.selection())).status).toBe(409);
  const second = await review([original]);
  expect((await call("import", second.selection("late"))).status).toBe(409);
  expect((await call("import", { ...second.selection(), path: path() })).status).toBe(400);
  const third = await review([original, { ...original, id: "late" }]);
  expect((await call("import", second.selection())).status).toBe(409);
  writeFileSync(path(), "a different file");
  expect(await ok("import", third.selection())).toMatchObject({ status: "unavailable", reason: expect.stringMatching(/changed/) });
  renameSync(localFolder, localFolder + "-offline");
  expect(await ok("import", third.selection())).toMatchObject({ status: "unavailable" });
  expect(media()).toEqual([]);
});

it.skipIf(process.platform === "win32")("rechecks authorization at commit if the editor disconnects during a probe", async () => {
  await connect();
  const { selection } = await review([clip()]);
  const probe = app.ctx.render.probeMedia.bind(app.ctx.render);
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    const result = await probe(...args);
    await ok("disconnect", { sessionId });
    return result;
  });
  const response = await call("import", selection());
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "immich_session" } });
  expect(media()).toEqual([]);
});

it.skipIf(process.platform === "win32")("doesn’t carry over album access across projects or let an old request replace the new selection", async () => {
  await connect();
  const first = project;
  const initial = await review([clip()]);
  project = app.ctx.repos.projects.insert(createProject("Other")).id;
  expect((await call("import", initial.selection())).status).toBe(409);
  project = first;
  const waiting = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(waiting.promise);
  const old = call("album", { sessionId, projectId: project, albumId: "shared" });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  const { selection } = await review([clip()]);
  waiting.resolve(page([]));
  expect((await old).status).toBe(409);
  expect(await ok("import", selection())).toEqual({ status: "added" });
  const file = media()[0]!;
  app.ctx.db.prepare("UPDATE media SET removed_at = ? WHERE id = ?").run(new Date().toISOString(), file.id);
  expect((await review([clip()])).videos).toMatchObject([{ status: "unavailable", reason: expect.stringMatching(/restore/i) }]);
  expect(media()).toEqual([]);
});

it.skipIf(process.platform === "win32")("lets the editor browse before approval without accepting a forged share, media ID or path", async () => {
  await connect();
  const first = await review([clip()], false);
  expect(first).toMatchObject({ approved: false, mounts: [{ label: "originals", count: 1 }], videos: [{ status: "unavailable" }] });
  expect(JSON.stringify(first)).not.toContain(localFolder);
  expect((await call("import", first.selection())).status).toBe(409);
  expect((await call("approve", { sessionId, snapshotId: first.snapshotId, mountId: "other" })).status).toBe(409);
  const grant = { sessionId, snapshotId: first.snapshotId, mountId: first.mounts[0]!.id };
  expect((await call("approve", { ...grant, path: root })).status).toBe(400);
  expect(await ok("approve", grant)).toMatchObject({ approved: true, videos: [{ status: "ready" }] });
  expect((await call("approve", grant)).status).toBe(409);
  expect((await review([clip()], false)).approved).toBe(true);
  await ok("disconnect", { sessionId });
  await connect();
  expect((await review([clip()], false)).approved).toBe(false);
  expect(media()).toEqual([]);
});

it("limits previews to the current connection’s covers and reviewed clips", async () => {
  await connect();
  const reviewed = await review([clip()], false);
  const preview = { sessionId, assetId: "one", kind: "thumbnail" };
  expect((await call("preview", { ...preview, assetId: "another" })).status).toBe(409);
  expect((await call("preview", { ...preview, kind: "original" })).status).toBe(400);
  expect(request).toHaveBeenCalledTimes(2);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  request.mockResolvedValueOnce(new Response(png, { headers: { "content-type": "image/png", "x-secret": apiKey } }));
  const response = await call("preview", preview);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.has("x-secret")).toBe(false);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  expect(reviewed.approved).toBe(false);
  await ok("disconnect", { sessionId });
  expect((await call("preview", preview)).status).toBe(409);
  expect(media()).toEqual([]);
});

it.skipIf(process.platform === "win32")("invalidates old selections after changing the approved network share", async () => {
  const second = join(root, "more");
  mkdirSync(join(second, "one"), { recursive: true });
  writeFileSync(join(second, "one", "take.mp4"), readFileSync(path()));
  extraMount = "\n//fixture/other on " + second + " (smbfs, nodev)";
  await connect();
  const first = await review([clip(), { ...clip(), id: "two", originalPath: "/data/other/one/take.mp4" }]);
  expect(first.videos.map(video => video.status)).toEqual(["ready", "unavailable"]);
  expect(first.mounts[0]?.label).toBe("more");
  const next = await ok("approve", { sessionId, snapshotId: first.snapshotId, mountId: first.mounts[0]!.id }) as ImmichReview;
  expect(next.videos.map(video => video.status)).toEqual(["unavailable", "ready"]);
  expect((await call("import", first.selection())).status).toBe(409);
  expect(media()).toHaveLength(0);
});

it("reports which album expired when a browsing session reaches its limit", async () => {
  const albums = Array.from({ length: 33 }, (_, i) => ({ id: "album" + i, albumName: "Sample" }));
  request.mockResolvedValueOnce(Response.json(albums));
  const { connection } = await ok("connect", setup()) as { connection: { sessionId: string } };
  const reviews: ImmichReview[] = [];
  for (const album of albums) {
    request.mockResolvedValueOnce(page([]));
    reviews.push(await ok("album", { sessionId: connection.sessionId, albumId: album.id }) as ImmichReview);
  }
  expect(reviews[31]?.expired).toEqual([]);
  expect(reviews[32]?.expired).toEqual([reviews[0]!.snapshotId]);
});
