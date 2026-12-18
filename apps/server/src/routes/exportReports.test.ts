import { copyFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ScarletClient, type ExportReport, type Render } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, type ProjectSettings } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { storeVersion } from "../services/timeline.js";

let directory: string, workspace: ScarletApp, projectId: string, version: string, settings: ProjectSettings, movie: string;
const clients: Client[] = [];

async function connect(allowProjectSwitch: boolean) {
  const api = new ScarletClient({ baseUrl: "https://reports.local", token: accessToken(workspace.ctx),
    fetch: async (input, init) => workspace.app.request(input, init) });
  const [engineSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createScarletMcpServer(api, { projectId, allowProjectSwitch, author: { type: "agent", name: "Test" } }).connect(engineSide);
  const client = new Client({ name: "report test", version: "1" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-report-test-"));
  workspace = createApp({ dataDir: join(directory, "library"), skillsSeedDir: join(directory, "empty"), env: {}, log: () => {} });
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Launch", { width: 160, height: 90, fps: 25 }));
  projectId = project.id;
  settings = project.settings;
  ctx.paths.ensureProject(projectId);
  ctx.repos.projects.putMedia(projectId, { id: "camera", name: "Camera", path: "camera.mp4", kind: "video", hasAudio: true, duration: 3, fps: 25 }, "ready");
  const timeline = emptyTimeline(projectId);
  timeline.tracks[0]!.clips = [makeMediaClip("camera", 0, 3, 0)];
  version = storeVersion(ctx, projectId, { ...timeline, audioEffects: [
    { type: "loudnorm", params: { i: -20, tp: -2 }, enabled: true }, { type: "limiter", params: { limitDb: -3 }, enabled: true },
  ] }, { parent: null }).version;
  ctx.repos.projects.initializeHead(projectId, null, version);
  // Ten black frames, a second that moves, then forty frames that hold still. The tone sits near -20 LUFS.
  movie = join(directory, "movie.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=c=black:s=160x90:r=25:d=0.4", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1",
    "-f", "lavfi", "-i", `sine=frequency=1000:sample_rate=${settings.sampleRate}:duration=3`, "-filter_complex",
    "[1:v]tpad=stop_mode=clone:stop_duration=1.6[moving];[0:v][moving]concat=n=2[v];[2:a]volume=-2dB[a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", String(settings.audioChannels), "-y", movie]);
});
afterAll(async () => {
  for (const client of clients) await client.close();
  await workspace?.ctx.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

let made = 0;
function exported(over: Partial<Render> = {}) {
  const { ctx } = workspace, id = `rnd_${++made}`;
  const path = `${id}.mp4`;
  if (over.path !== null) copyFileSync(movie, join(ctx.paths.renders(projectId), path));
  return ctx.repos.renders.put({ id, projectId, version, kind: "full", quality: "delivery", projectSettings: settings, range: null, key: id, path,
    state: "done", progress: 1, width: 160, height: 90, createdAt: new Date(Date.UTC(2026, 11, 17, 0, made)).toISOString(), ...over });
}
async function reports(query = "") {
  const response = await workspace.app.request(`/api/projects/${projectId}/export-reports${query}`, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
  return { status: response.status, ...await response.json() as { exports: ExportReport[]; error?: { code: string } } };
}
/** Ask again while a file is being read, as the tool says to. A busy computer can take longer than one call waits. */
async function finished(ask: () => Promise<ExportReport[]>) {
  for (;;) {
    const found = await ask();
    if (found.every(report => report.state !== "measuring")) return found;
  }
}
const measured = (query = "") => finished(async () => (await reports(query)).exports);

it("offers the report as a read to external clients and leaves it out of Scarlet's own tools", async () => {
  const [external, own] = [await connect(true), await connect(false)];
  expect((await external.listTools()).tools.find(tool => tool.name === "export_report")?.annotations?.readOnlyHint).toBe(true);
  expect((await own.listTools()).tools.some(tool => tool.name === "export_report")).toBe(false);
});

it("says which mixes have no export without starting one", async () => {
  expect((await reports()).exports).toEqual([{ mix: "main", version, state: "not_exported" }]);
  expect(workspace.ctx.repos.renders.select("project_id = ?", [projectId])).toEqual([]);
});

it("measures the finished file beside what its mix asks for", async () => {
  const render = exported();
  const external = await connect(true);
  const [report] = await finished(async () => {
    const result = await external.callTool({ name: "export_report", arguments: {} }) as CallToolResult;
    return JSON.parse(result.content.find(block => block.type === "text")!.text as string).exports as ExportReport[];
  });
  expect(report).toMatchObject({ mix: "main", version, state: "ready", renderId: render.id,
    file: { duration: 3, frames: 75, width: 160, height: 90, fps: 25, sampleRate: settings.sampleRate, audioChannels: settings.audioChannels },
    settings: { duration: 3, frames: 75, width: 160, height: 90, fps: 25, integratedLufs: -20, truePeakDbtp: -3 },
    matches: { duration: true, frames: true, size: true, fps: true, sound: true } });
  expect(report!.black).toMatchObject({ count: 1, longest: [[0, expect.closeTo(0.4, 2)]] });
  expect(report!.frozen!.longest.at(-1)).toEqual([expect.closeTo(1.36, 1), 3]);
  const { file, matches } = report!;
  expect(matches!.integratedLufs).toBe(Math.abs(file!.integratedLufs! + 20) <= 1);
  expect(matches!.truePeakDbtp).toBe(file!.truePeakDbtp! <= -3);
});

it("reports a file that isn't what the mix asks for, and holds nothing back", async () => {
  const taller = exported({ projectSettings: { ...settings, fps: 30 }, width: 1920, height: 1080, range: { start: 0, end: 2 } });
  const [report] = await measured(`?renderId=${taller.id}`);
  expect(report).toMatchObject({ mix: null, state: "ready", range: { start: 0, end: 2 }, settings: { duration: 2, frames: 60 },
    matches: { duration: false, frames: false, size: false, fps: false, sound: true } });
  // It was made with other settings, so the mix's own latest export is still the one before it.
  expect((await measured())[0]).toMatchObject({ mix: "main", renderId: "rnd_1" });
});

it("comes back while a file is still being read, and says when its copy is gone", async () => {
  const fresh = exported();
  expect((await reports("?wait=0")).exports[0]).toEqual({ mix: "main", version, state: "measuring", renderId: fresh.id });
  expect((await measured())[0]).toMatchObject({ state: "ready", renderId: fresh.id });
  const gone = exported({ path: null });
  expect((await reports(`?renderId=${gone.id}`)).exports[0]).toMatchObject({ state: "unavailable", problem: expect.stringContaining("Export it again") });
});

it("refuses a render that isn't a finished export or belongs elsewhere", async () => {
  expect(await reports(`?renderId=${exported({ state: "running" }).id}`)).toMatchObject({ status: 409, error: { code: "not_exported" } });
  expect(await reports(`?renderId=${exported({ kind: "segment" }).id}`)).toMatchObject({ status: 409 });
  const other = workspace.ctx.repos.projects.insert(createProject("Other")).id;
  expect(await reports(`?renderId=${exported({ projectId: other, path: null }).id}`)).toMatchObject({ status: 404 });
});
