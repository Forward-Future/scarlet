import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { probeMedia } from "@scarlet/render";
import type { EditAudioResult, WatchClipResult } from "@scarlet/shared";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { approveChange, proposeChange } from "../services/changes.js";
import { editorFirst } from "../services/editorFirst.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-watch-clip-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  workspace.ctx.speakers.beside = false;
  workspace.ctx.repos.settings.update({ transcription: { provider: "none" } });
  project = workspace.ctx.repos.projects.insert(createProject("Watching"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: "Bearer " + accessToken(workspace.ctx), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  });
}

/** Asks for a clip until it is made, as the watch tool does. */
async function clipOf(body: object): Promise<Extract<WatchClipResult, { state: "ready" }>> {
  for (let i = 0; i < 120; i++) {
    const res = await api("POST", `/projects/${project.id}/watch-clip?wait=5`, body);
    expect(res.status, await res.clone().text()).toBe(200);
    const clip = await res.json() as WatchClipResult;
    if (clip.state === "ready") return clip;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error("The clip was never made.");
}

async function twoPieces() {
  const src = join(directory, "camera.mp4");
  await ffmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=8", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "24", "-c:a", "aac", "-shortest", src]);
  const imported = await api("POST", `/projects/${project.id}/media/import`, { path: src });
  expect(imported.status).toBe(201);
  const { media } = await imported.json() as { media: MediaAsset };
  // The edit: the recording's 1–3 s, then its 5–7 s, picture and sound.
  const piece = (track: string, id: string, at: number, from: number) =>
    ({ op: "addClip", trackId: track, clip: { id, kind: "media", mediaId: media.id, timelineIn: at, sourceIn: from, sourceOut: from + 2 } }) as const;
  const { change } = proposeChange(workspace.ctx, localUser(workspace.ctx), project.id, { intent: "requested", description: "Two pieces",
    ops: [piece("v1", "v-a", 0, 1), piece("v1", "v-b", 2, 5), piece("a1", "a-a", 0, 1), piece("a1", "a-b", 2, 5)] });
  if (change.state !== "approved") approveChange(workspace.ctx, localUser(workspace.ctx), change, {});
  expect(workspace.ctx.repos.projects.get(project.id)!.head).toBeTruthy();

  return media;
}

it("returns the requested edited sound right to both edges, without rendering a picture", async () => {
  await twoPieces();
  const { ctx } = workspace;
  const request = async (from: number, to: number) => {
    const response = await api("POST", `/projects/${project.id}/edit-audio`, { from, to });
    expect(response.status).toBe(200);
    return await response.json() as EditAudioResult;
  };
  // The first range crosses the cut. Rounding either end to its nearest frame would lose sound.
  for (const [from, to] of [[1.029, 2.011], [0, 4]] as const) {
    const pending = await request(from, to);
    if (pending.state !== "preparing") throw new Error("Expected a new audition");
    while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
    const result = await request(from, to);
    if (result.state !== "ready") throw new Error("Expected the mixed sound");
    expect(result).toMatchObject({ from, to, version: ctx.repos.projects.get(project.id)!.head });
    const pcm = Buffer.from(result.wav, "base64").subarray(44);
    expect(pcm.length).toBe(2 * Math.round((to - from) * 16000));
    expect(pcm.subarray(0, 160).some(byte => byte !== 0)).toBe(true);
    expect(pcm.subarray(-160).some(byte => byte !== 0)).toBe(true);
    const render = ctx.repos.renders.get(pending.renderIds[0]!)!;
    expect(render.audioOnly).toBe(true);
    const file = join(ctx.paths.renders(project.id), render.path!);
    expect((await probeMedia(file)).hasVideo).toBe(false);
  }
});

it("makes a watch clip of the edit from its playback sections until the recordings have preview copies, then from the copies", async () => {
  const media = await twoPieces();
  // The copy may finish while the first request is polling. Both stretches share
  // one minute-long piece, so observe its priority from the very first request.
  const draw = workspace.ctx.render.renderRange;
  const priorities: boolean[] = [];
  vi.spyOn(workspace.ctx.render, "renderRange").mockImplementation((...args) => {
    if (args[4]?.pictureSource) priorities.push(editorFirst.current()?.() ?? false);
    return draw(...args);
  });
  const first = await clipOf({ from: 0, to: 4 });
  expect(first).toMatchObject({ clock: "edit", from: 0, to: 4, sound: true });
  const file = join(directory, "first.mp4");
  writeFileSync(file, Buffer.from(first.mp4, "base64"));
  expect(await probeMedia(file)).toMatchObject({ height: 360, hasAudio: true });

  // Once the recording's preview copy is made, a stretch is drawn from it in one pass, at no more than 360 high.
  await api("POST", `/media/${media.id}/playback-cache`, {});
  for (let i = 0; i < 120; i++) {
    const cache = await (await api("GET", `/media/${media.id}/playback-cache`)).json() as { state?: string; status?: { state: string } };
    if ((cache.status?.state ?? cache.state) === "ready") break;
    await new Promise(r => setTimeout(r, 250));
  }
  const renders = workspace.ctx.repos.renders.select("project_id = ?", [project.id]).length;
  const second = await clipOf({ from: 1, to: 3.5 });
  expect(priorities).toEqual([true]);
  // Drawn by the watch copy, not by another playback render.
  expect(workspace.ctx.repos.renders.select("project_id = ?", [project.id])).toHaveLength(renders);
  expect(second).toMatchObject({ clock: "edit", from: 1, to: 3.5 });
  writeFileSync(file, Buffer.from(second.mp4, "base64"));
  const meta = await probeMedia(file);
  expect(meta.height).toBeLessThanOrEqual(360);
  expect(meta.duration).toBeCloseTo(2.5, 0);
}, 60_000);
