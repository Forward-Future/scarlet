import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TASK_HEADER } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import { conflict } from "../errors.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import type { outputFolder } from "../services/headlessOutput.js";
import { storeVersion } from "../services/timeline.js";

// headlessOutput.test.ts exercises the real approved-folder checks on Linux, macOS and Windows.
// This stands in for it so the mix-loop tests stay fast and focused: one folder, no replacing,
// and a name taken before the render refuses that file.
vi.mock("../services/headlessOutput.js", async importOriginal => ({
  ...await importOriginal<object>(),
  async prepareHeadlessOutput({ root }: { root: string }, name: string) {
    if (readdirSync(root).includes(name)) throw conflict("output_exists", "That output file already exists. Choose a different name.");
    return { publish: (source: string) => copyFile(source, join(root, name), constants.COPYFILE_EXCL), close: async () => {} };
  },
}));

let root: string, output: string, engine: ScarletApp, id: string;
const rendered: Array<{ version: string; width: number }> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-export-mixes-"));
  output = join(root, "exports");
  mkdirSync(output);
  rendered.length = 0;
  engine = createApp({ dataDir: join(root, "library"), env: {}, log: () => {},
    headless: { exportDir: { root: output, dev: 0n, ino: 0n } satisfies ReturnType<typeof outputFolder> },
    render: { ...scarletRenderAdapter, async renderFullCached(project, timeline, _cache, file) {
      rendered.push({ version: timeline.version, width: project.settings.width });
      writeFileSync(file, timeline.version);
    } } });
  const { ctx } = engine;
  id = ctx.repos.projects.insert(createProject("Launch: day 1")).id;
  ctx.repos.projects.putMedia(id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
});
afterEach(async () => {
  await engine?.ctx.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Put a mix on its own cut, as the editor's mixes are: each with a version and, if given, settings of its own. */
function mix(name: string, seconds: number | undefined, settings?: object) {
  const { ctx } = engine, project = ctx.repos.projects.header(id)!;
  const version = seconds === undefined ? null : storeVersion(ctx, id, timelineFromKeepRanges(id, "camera", [{ start: 0, end: seconds }]), { parent: null }).version;
  if (name === project.branch) ctx.repos.projects.update(id, { head: version });
  else ctx.db.prepare("INSERT INTO cut_branches (project_id, name, head, settings) VALUES (?, ?, ?, ?)")
    .run(id, name, version, settings ? JSON.stringify({ ...project.settings, ...settings }) : null);
  return version!;
}
const send = (body: unknown, headers: Record<string, string> = {}) => engine.app.request(`/api/projects/${id}/headless-export`, {
  method: "POST", body: JSON.stringify(body), headers: { Authorization: `Bearer ${accessToken(engine.ctx)}`, "Content-Type": "application/json", ...headers },
});
const save = async (body: unknown) => (await send(body)).json();

it("saves each named mix once with its own cut and settings, under a safe name", async () => {
  const main = mix("main", 30), tall = mix("9:16", 10, { width: 1080, height: 1920, aspect: "9:16" });
  mix("unasked", 5);
  const result = await save({ mixes: ["main", "9:16", "main"], name: "{project} - {mix}" });
  expect(result).toMatchObject({ projectId: id, files: [
    { mix: "main", out: "Launch day 1 - main.mp4", version: main, renderId: expect.any(String) },
    { mix: "9:16", out: "Launch day 1 - 9 16.mp4", version: tall, renderId: expect.any(String) },
  ] });
  expect(rendered).toEqual([{ version: main, width: 1920 }, { version: tall, width: 1080 }]);
  expect(readdirSync(output).sort()).toEqual(["Launch day 1 - 9 16.mp4", "Launch day 1 - main.mp4"]);
  expect(readFileSync(join(output, "Launch day 1 - 9 16.mp4"), "utf8")).toBe(tall);
});

it("goes on past a mix that is missing, empty, taken or fails, and says why in its place", async () => {
  mix("main", 30);
  mix("empty", undefined);
  mix("taken", 20);
  const broken = mix("broken", 15), last = mix("last", 10);
  writeFileSync(join(output, "taken.mp4"), "the editor's file");
  const render = engine.ctx.render.renderFullCached;
  vi.spyOn(engine.ctx.render, "renderFullCached").mockImplementation(async (...args) => {
    if (args[1].version === broken) throw new Error("no picture");
    return render(...args);
  });
  const { files } = await save({ mixes: ["gone", "empty", "taken", "broken", "last"], name: "{mix}" });
  expect(files).toEqual([
    { mix: "gone", out: "gone.mp4", error: { message: expect.any(String) } },
    { mix: "empty", out: "empty.mp4", error: { message: expect.stringContaining("Add footage") } },
    { mix: "taken", out: "taken.mp4", error: { message: expect.stringContaining("already exists") } },
    { mix: "broken", out: "broken.mp4", error: { message: expect.any(String) } },
    { mix: "last", out: "last.mp4", version: last, renderId: expect.any(String), check: expect.any(Object) },
  ]);
  expect(rendered.map(render => render.version)).toEqual([last]);
  expect(readFileSync(join(output, "taken.mp4"), "utf8")).toBe("the editor's file");
  expect(readdirSync(output).sort()).toEqual(["last.mp4", "taken.mp4"]);
});

it("saves every mix with \"all\", telling apart mixes whose names come out the same, as each was when asked", async () => {
  const first = mix("Cut?", 10), second = mix("cut", 20), main = mix("main", 30);
  const render = engine.ctx.render.renderFullCached;
  vi.spyOn(engine.ctx.render, "renderFullCached").mockImplementationOnce(async (...args) => {
    engine.ctx.db.prepare("UPDATE cut_branches SET head = ? WHERE project_id = ? AND name = 'cut'").run(first, id);
    return render(...args);
  });
  const { files } = await save({ mixes: "all", name: "{mix}" });
  expect(files.map((file: { mix: string; out: string; version: string }) => [file.mix, file.out, file.version])).toEqual([
    ["Cut?", "Cut.mp4", first], ["cut", "cut (2).mp4", second], ["main", "main.mp4", main],
  ]);
});

it("returns the measurements of each saved file", async () => {
  mix("main", 2);
  const { fps, sampleRate } = engine.ctx.repos.projects.header(id)!.settings;
  const movie = join(root, "movie.mp4");
  await ffmpeg(["-f", "lavfi", "-i", `testsrc2=s=160x90:r=${fps}:d=1`, "-f", "lavfi", "-i", `sine=sample_rate=${sampleRate}:duration=1`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", movie]);
  vi.spyOn(engine.ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => copyFileSync(movie, file));
  const { files: [file] } = await save({ mixes: ["main"], name: "{mix}" });
  // The file came out a second short of its mix. It is saved all the same, with both figures.
  expect(file.check).toMatchObject({ mix: "main", state: "ready", file: { duration: 1, frames: fps, width: 160 },
    settings: { duration: 2, frames: 2 * fps, width: 1920 }, matches: { duration: false, frames: false, size: false, fps: true } });
  expect(readdirSync(output)).toEqual(["main.mp4"]);
});

it("keeps to the export route's callers and refuses a bad request before rendering anything", async () => {
  mix("main", 30);
  const body = { mixes: ["main"], name: "{mix}" };
  for (const headers of [{ [PEER_HEADER]: "1" }, { [TASK_HEADER]: "task" }, { Authorization: `Bearer ${editorToken(engine.ctx)}` }]) {
    expect((await send(body, headers)).status).toBe(403);
  }
  expect((await send(body, { Authorization: "" })).status).toBe(401);
  for (const bad of [{ ...body, name: "../{mix}" }, { ...body, name: "{date}" }, { ...body, mixes: [] }, { mixes: ["main"] }, { ...body, out: "a.mp4" }, { ...body, overwrite: true }]) {
    expect((await send(bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect(rendered).toEqual([]);
  expect(readdirSync(output)).toEqual([]);
});
