import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-luts-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("LUTs"));
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const post = (body: unknown) => workspace.app.request(`/api/projects/${project.id}/luts`, {
  method: "POST", body: JSON.stringify(body),
  headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
});
const cube = ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");

it("keeps a checked LUT in the project's media folder, outside the media list, for lut effects", async () => {
  const response = await post({ name: "S-Log3 to 709 (mine).cube", text: cube });
  expect(response.status).toBe(201);
  const { file, effect } = await response.json() as { file: string; effect: unknown };
  expect(file).toMatch(/^luts\/S-Log3 to 709 -mine-?-[0-9a-f]{10}\.cube$/);
  expect(effect).toEqual({ type: "lut", params: { file }, enabled: true });
  expect(readFileSync(join(workspace.ctx.paths.media(project.id), file), "utf8")).toBe(cube);
  expect(workspace.ctx.repos.projects.get(project.id)?.media ?? []).toEqual([]);

  // The same LUT again is the same file.
  expect((await (await post({ name: "S-Log3 to 709 (mine).cube", text: cube })).json() as { file: string }).file).toBe(file);
});

it("says what is wrong with a file FFmpeg couldn't apply, and keeps nothing", async () => {
  const short = await post({ name: "broken.cube", text: cube.split("\n").slice(0, 5).join("\n") });
  expect(short.status).toBe(400);
  expect(await short.json()).toMatchObject({ error: { code: "bad_lut", message: expect.stringMatching(/8 rows/) } });
  const notLut = await post({ name: "look.png", text: cube });
  expect(notLut.status).toBe(400);
  expect(existsSync(join(workspace.ctx.paths.media(project.id), "luts"))).toBe(false);
});

it("builds a look from plain settings, kept apart from LUTs that convert Log", async () => {
  const look = await post({ name: "Warm soft", look: { warmth: 0.25, contrast: -0.2 } });
  expect(look.status).toBe(201);
  const { file } = await look.json() as { file: string };
  expect(file).toMatch(/^looks\/Warm soft-[0-9a-f]{10}\.cube$/);
  expect(readFileSync(join(workspace.ctx.paths.media(project.id), file), "utf8")).toContain('TITLE "Warm soft"');

  const baked = await post({ name: "Sony warm", look: { warmth: 0.25 }, fromLog: { curve: "S-Log3" } });
  expect((await baked.json() as { file: string }).file).toMatch(/^luts\/Sony warm-/);
  const unknown = await post({ name: "Mystery", look: {}, fromLog: { curve: "Mystery Log" } });
  expect(unknown.status).toBe(400);
  expect((await post({ name: "Too much", look: { contrast: 4 } })).status).toBe(400);
});
