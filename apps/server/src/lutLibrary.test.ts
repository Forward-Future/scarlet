import { execFileSync } from "node:child_process";
import files, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveLutFile } from "@scarlet/render";
import type { SavedLut } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken, editorToken } from "./auth.js";
import { FFMPEG } from "./render/ffmpeg.js";
import { storeVersion } from "./services/timeline.js";

let directory: string;
let workspace: ScarletApp;

const open = () => { workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} }); };
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-lut-library-"));
  open();
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const cube = ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
const upload = (name: string, text: string) => {
  const form = new FormData();
  form.append("file", new Blob([text]), name);
  return workspace.app.request("/api/luts/import", { method: "POST", body: form, headers: auth() });
};

it("saves a LUT for every project, lists it, keeps the same file once, and lets a clip's lut effect find it", async () => {
  const saved = await upload("Teal_orange-v2.cube", cube);
  expect(saved.status).toBe(201);
  const { lut } = await saved.json() as { lut: SavedLut };
  expect(lut).toMatchObject({ name: "Teal orange v2", fileName: "Teal_orange-v2.cube" });
  const again = await (await upload("Teal_orange-v2.cube", cube)).json() as { lut: SavedLut };
  expect(again.lut.id).toBe(lut.id);
  const listed = await (await workspace.app.request("/api/luts", { headers: auth() })).json() as { luts: SavedLut[] };
  expect(listed.luts.map(l => l.id)).toEqual([lut.id]);
  // A clip in any project names it by its file, which the renderer looks for among the library's LUTs.
  // Both resolved, as the same file can be written two ways: /var or /private/var on a Mac, RUNNER~1 or runneradmin on Windows.
  const found = resolveLutFile(lut.path, join(directory, "no-project"), workspace.ctx.paths.lutRoots);
  expect(found && realpathSync.native(found)).toBe(realpathSync.native(join(workspace.ctx.paths.luts, lut.path)));
});

it("takes a file from disk by its path in the desktop app, and refuses one that isn't a LUT FFmpeg can read", async () => {
  const onDisk = join(directory, "Sony S-Log3.cube");
  writeFileSync(onDisk, cube);
  const headers = { Authorization: "Bearer " + editorToken(workspace.ctx), "Content-Type": "application/json" };
  const fromPath = await workspace.app.request("/api/luts/import", { method: "POST", body: JSON.stringify({ path: onDisk }), headers });
  expect(fromPath.status).toBe(201);
  const broken = await upload("broken.cube", cube.split("\n").slice(0, 4).join("\n"));
  expect(broken.status).toBe(400);
  expect(await broken.json()).toMatchObject({ error: { code: "bad_lut" } });
  const notLut = join(directory, "notes.txt");
  writeFileSync(notLut, cube);
  expect((await workspace.app.request("/api/luts/import", { method: "POST", body: JSON.stringify({ path: notLut }), headers })).status).toBe(400);
});

it("deletes a saved LUT and its file", async () => {
  const { lut } = await (await upload("look.cube", cube)).json() as { lut: SavedLut };
  expect((await workspace.app.request(`/api/luts/${lut.id}`, { method: "DELETE", headers: auth() })).status).toBe(200);
  expect(existsSync(join(workspace.ctx.paths.luts, lut.path))).toBe(false);
  expect((await (await workspace.app.request("/api/luts", { headers: auth() })).json() as { luts: SavedLut[] }).luts).toEqual([]);
});

it("saves a LUT though a scanner on Windows holds its file, and then the list of them, for a moment", async () => {
  const { platform } = process;
  const held = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  // The token is there already, so nothing here asks Windows to protect it.
  auth();
  Object.defineProperty(process, "platform", { value: "win32" });
  const file = vi.spyOn(fs, "rename").mockRejectedValueOnce(held());
  const written = vi.spyOn(files, "renameSync").mockImplementationOnce(() => { throw held(); });
  syncBuiltinESMExports();
  try {
    const response = await upload("look.cube", cube);
    expect(response.status, await response.clone().text()).toBe(201);
    const { lut } = await response.json() as { lut: SavedLut };
    expect(readdirSync(workspace.ctx.paths.luts).sort()).toEqual(["index.json", lut.path]);
    expect([file, written].map(rename => rename.mock.calls.length)).toEqual([2, 2]);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: platform });
  }
});

const add = async (name: string, text: string) => (await (await upload(name, text)).json() as { lut: SavedLut }).lut;
const saved = async () => (await (await workspace.app.request("/api/luts", { headers: auth() })).json() as { luts: SavedLut[] }).luts;
const list = () => join(workspace.ctx.paths.luts, "index.json");

it("keeps every LUT when the list of them was cut short", async () => {
  const titled = await add("teal.cube", `TITLE "Teal orange"\n${cube}`), plain = await add("plain.cube", cube), warm = await add("warm.cube", `${cube}\n`);
  // What a power cut can leave of the list, which has the newest first.
  const left = readFileSync(list(), "utf8").split(plain.id)[0]!;
  writeFileSync(list(), left);
  const cool = await add("cool.cube", `${cube}\n\n`);
  // Two names went with the list. One of the files says its own.
  const names = (await saved()).map(l => [l.id, l.name]);
  expect(Object.fromEntries(names)).toEqual({ [cool.id]: "Cool", [warm.id]: "Warm", [plain.id]: "LUT", [titled.id]: "Teal orange" });
  expect((await saved()).find(l => l.id === warm.id)).toEqual(warm);
  // What was left of the list stays beside it.
  const beside = readdirSync(workspace.ctx.paths.luts).filter(name => name.startsWith("index.json."));
  expect(beside.map(name => readFileSync(join(workspace.ctx.paths.luts, name), "utf8"))).toEqual([left]);
});

it("puts a damaged list of LUTs right as Scarlet starts", async () => {
  const lut = await add("teal.cube", `TITLE "Teal orange"\n${cube}`);
  // A power cut can leave zeros in the place of a file, and nothing at all in the newest one.
  writeFileSync(list(), "\0".repeat(300));
  writeFileSync(join(workspace.ctx.paths.luts, "lut_empty.cube"), "");
  await workspace.ctx.close();
  open();
  while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]);
  expect(await saved()).toEqual([{ ...lut, name: "Teal orange", fileName: lut.path, createdAt: expect.any(String) }]);
});

it("puts back both of two LUTs whose files have one title, as long as a name can be", async () => {
  const title = "a".repeat(120);
  const first = await add("one.cube", `TITLE "${title}"\n${cube}`), second = await add("two.cube", `TITLE "${title}"\n${cube}\n`);
  writeFileSync(list(), "");
  const cool = await add("cool.cube", cube);
  const luts = await saved();
  expect(luts.map(l => l.id).sort()).toEqual([first.id, second.id, cool.id].sort());
  expect(luts.map(l => l.name).sort()).toEqual(["Cool", `${"a".repeat(118)} 2`, title]);
});

it("turns down a LUT its list couldn't be read back with", async () => {
  const lut = await add("warm.cube", cube);
  expect((await upload(`${"a".repeat(300)}.cube`, cube)).status).toBe(400);
  expect(readdirSync(workspace.ctx.paths.luts).sort()).toEqual(["index.json", lut.path]);
  expect((await add("cool.cube", cube)).name).toBe("Cool");
  expect((await saved()).map(l => l.name)).toEqual(["Cool", "Warm"]);
});

// Windows has no such permission, and root reads the file all the same.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("saves no LUT while the list of them can't be read, so the rest stay in it", async () => {
  const lut = await add("warm.cube", cube);
  chmodSync(list(), 0o000);
  const refused = await upload("cool.cube", `${cube}\n`);
  chmodSync(list(), 0o600);
  expect(await saved()).toEqual([lut]);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "library_unreadable", message: "Scarlet couldn’t read its list of LUTs." } });
  expect(readdirSync(workspace.ctx.paths.luts).sort()).toEqual(["index.json", lut.path]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps a LUT whose file can't be read just as a damaged list is put right", async () => {
  const lut = await add("teal.cube", `TITLE "Teal orange"\n${cube}`), file = join(workspace.ctx.paths.luts, lut.path);
  writeFileSync(list(), "");
  chmodSync(file, 0o000);
  const cool = await add("cool.cube", cube);
  chmodSync(file, 0o600);
  expect((await saved()).map(l => [l.id, l.name])).toEqual([[cool.id, "Cool"], [lut.id, "LUT"]]);
});

/** A red shot with a LUT on it: which of red, green and blue leads in a frame of the video and in its export. */
function redShot(file: string) {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Looks", { width: 160, height: 90, fps: 25, aspect: "16:9" }));
  const media = ctx.paths.media(project.id);
  mkdirSync(media, { recursive: true });
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=25:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(media, "camera.mp4")]);
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 1, width: 160, height: 90, fps: 25, hasAudio: false }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]);
  timeline.tracks[0]!.clips.forEach(clip => { if (clip.kind === "media") clip.effects = [{ type: "lut", params: { file }, enabled: true }]; });
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const leads = (args: string[], input?: Buffer) => {
    const pixel = execFileSync(FFMPEG, ["-v", "error", ...args, "-frames:v", "1", "-vf", "scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"], { input });
    return ["red", "green", "blue"][[...pixel].indexOf(Math.max(...pixel))];
  };
  return {
    async frame() {
      const response = await workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25`, { headers: auth() });
      const picture = Buffer.from(await response.arrayBuffer());
      return response.status === 200 ? leads(["-i", "pipe:0"], picture) : picture.toString();
    },
    async exported() {
      const { id } = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "delivery", range: null });
      while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
      const render = ctx.repos.renders.get(id)!;
      return render.state === "done" ? leads(["-i", join(ctx.paths.renders(project.id), render.path!)]) : render.error;
    },
  };
}
/** Red for blue and blue for red, so a picture shows whether its LUT was drawn. */
const swap = Array.from({ length: 8 }, (_, i) => `${(i >> 2) & 1} ${(i >> 1) & 1} ${i & 1}`);

it("plays and exports a clip without its LUT once that is deleted", async () => {
  const { lut } = await (await upload("swap.cube", ["LUT_3D_SIZE 2", ...swap].join("\n"))).json() as { lut: SavedLut };
  const shot = redShot(lut.path);
  expect(await shot.frame()).toBe("blue");
  expect((await workspace.app.request(`/api/luts/${lut.id}`, { method: "DELETE", headers: auth() })).status).toBe(200);
  expect(await shot.frame()).toBe("red");
  expect(await shot.exported()).toBe("red");
});

it("draws and exports a LUT with an input range after its size, one saved before included", async () => {
  // As DaVinci Resolve writes its own looks. An earlier version kept the file like this, so it is on disk as it came.
  mkdirSync(workspace.ctx.paths.luts, { recursive: true });
  writeFileSync(join(workspace.ctx.paths.luts, "lut_film.cube"), ["LUT_3D_SIZE 2", "LUT_3D_INPUT_RANGE 0.0 1.0", "", ...swap].join("\n"));
  const shot = redShot("lut_film.cube");
  expect(await shot.frame()).toBe("blue");
  expect(await shot.exported()).toBe("blue");
});
