import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { contactSheet, extractFrame, makeProxy, probeMedia, PREVIEW_COPY_ACTIVITY_THRESHOLD, renderTimelineFrame, resolveFfmpeg, runCapture, spawnStats, UNLABELLED_SHEET } from "@scarlet/render";
import { ScarletClient, type InspectionResult } from "@scarlet/shared";
import { applyOps, createProject, emptyTimeline, makeMediaClip, timelineFromKeepRanges, type MediaAsset } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken, localUser } from "./auth.js";
import { proposeChange } from "./services/changes.js";
import { storeVersion } from "./services/timeline.js";
import { pictureDecoder, pictureLane } from "./services/pictureWork.js";
import { previewPictures, previewIdentity } from "./services/previewPictures.js";
import * as pictureCopies from "./services/previewPictures.js";
import * as machine from "./services/machine.js";
import * as stillText from "./services/stillText.js";
import { createTask } from "./services/tasks.js";
import { claimTask } from "./services/taskQueue.js";

let directory: string, workspace: ScarletApp, client: ScarletClient;
let projectId: string, base: string;
const fetchFromWorkspace: typeof fetch = async (input, init) => workspace.app.request(input, init);
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-inspect-"));
  workspace = createApp({ dataDir: directory, env: {}, log: () => {} });
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Inspection", { width: 320, height: 180, fps: 25 }));
  projectId = project.id;
  ctx.paths.ensureProject(projectId);
  const file = join(ctx.paths.media(projectId), "sample.mp4");
  // The existing shot goes black at 2.16. Audio ramps down gradually during
  // the passage we'll remove, making the level step at the new join audible.
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=4",
    "-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*440*t)*exp(-3*clip(t-1.2\\,0\\,1.5)):d=4",
    "-vf", "drawbox=color=black:t=fill:enable='gte(t,2.16)'", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", file]);
  ctx.repos.projects.putMedia(project.id, { id: "m", kind: "video", name: "sample", path: "sample.mp4",
    hasAudio: true, duration: 4, fps: 25, width: 320, height: 180 }, "ready");
  const tl = emptyTimeline(projectId);
  tl.tracks[0]!.clips = [makeMediaClip("m", 0, 4, 0, { id: "v" })];
  base = storeVersion(ctx, projectId, tl, { parent: null }).version;
  ctx.repos.projects.initializeHead(projectId, null, base);
  client = new ScarletClient({ baseUrl: "https://inspection.local", token: accessToken(ctx),
    fetch: fetchFromWorkspace });
});
afterAll(async () => { await workspace?.ctx.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

it("exports a selected range at a chosen output height through the engine", async () => {
  // Export asks for this; Scarlet points the editor to it instead of rendering from the chat (`open_export`).
  const { render } = await client.requestRender(projectId, {
    kind: "export", version: base, range: { start: 1, end: 2 }, quality: "delivery", exportOptions: { height: 144, omitCaptions: true },
  });
  expect(render).toMatchObject({ kind: "export", range: { start: 1, end: 2 } });
  await expect.poll(async () => (await client.render(render.id)).render.state, { timeout: 15000 }).toBe("done");
  const { path } = (await client.render(render.id)).render;
  const output = await probeMedia(join(workspace.ctx.paths.renders(projectId), path!));
  expect(output.height).toBe(144);
  expect(output.duration).toBeCloseTo(1, 1);
});

it("inspects and saves a spherical camera move, and requires a fresh look when its angle changes", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Panorama", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  const root = ctx.paths.media(id);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x160:r=25:d=1",
    "-vf", "drawbox=x=160:y=0:w=160:h=160:color=blue:t=fill", "-c:v", "libx264", "-threads", "1", join(root, "panorama.mp4")]);
  ctx.repos.projects.putMedia(id, { id: "sphere", kind: "video", name: "Panorama", path: "panorama.mp4",
    hasAudio: false, duration: 1, fps: 25, width: 320, height: 160, projection: "equirectangular" }, "ready");
  const draft = emptyTimeline(id);
  draft.tracks[0]!.clips = [makeMediaClip("sphere", 0, 1, 0, { id: "panorama" })];
  const { version } = storeVersion(ctx, id, draft, { parent: null });
  ctx.repos.projects.initializeHead(id, null, version);
  const editor = new Client({ name: "test", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId: id, author: { type: "human", name: "Editor" }, fetch: fetchFromWorkspace });
  await server.connect(engineSide);
  await editor.connect(editorSide);
  const call = (name: string, args: Record<string, unknown>) => editor.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const pose = (yaw: number) => ({ yaw, pitch: 0, roll: 0, fov: 60 });
  const color = async (result: CallToolResult, index = 0) => {
    expect(result.isError, result.content.find(block => block.type === "text")?.text).toBeFalsy();
    const image = result.content.filter(block => block.type === "image")[index]!;
    const { stdout: pixels } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
      "-vf", "crop=2:2:(iw-2)/2:(ih-2)/2", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { stdin: Buffer.from(image.data, "base64") });
    return Array.from(pixels.subarray(0, 3));
  };
  const isRed = ([red, green, blue]: number[]) => red! > 180 && green! < 50 && blue! < 50;
  const isBlue = ([red, green, blue]: number[]) => blue! > 180 && red! < 50 && green! < 50;
  const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  try {
    expect(isRed(await color(await call("media_frame", { mediaId: "sphere", t: 0.2, width: 320, sphericalCamera: pose(-90) })))).toBe(true);
    expect(isBlue(await color(await call("media_frame", { mediaId: "sphere", t: 0.2, width: 320, sphericalCamera: pose(90) })))).toBe(true);
    const sphericalCamera = { ...pose(-90), keyframes: [{ ...pose(-90), time: 0, ease: "linear" }, { ...pose(75), time: 0.8, ease: "linear" }] };
    const saved = await call("timeline_propose", { fromVersion: version, intent: "requested", autoApprove: true,
      description: "Panned across the panorama", reason: "The request called for the view to turn.",
      ops: [{ op: "updateClip", clipId: "panorama", patch: { sphericalCamera } }] });
    const answer = saved.content.find(block => block.type === "text")!.text;
    expect(saved.isError, answer).toBeFalsy();
    const { toVersion } = JSON.parse(answer);
    expect(ctx.repos.versions.get(id, toVersion)!.timeline.tracks[0]!.clips[0]).toMatchObject({ sphericalCamera });
    const frames = await call("timeline_frame", { version: toVersion, times: [0.12, 0.72], width: 320 });
    expect(isRed(await color(frames))).toBe(true);
    expect(isBlue(await color(frames, 1))).toBe(true);

    const update = (patch: Record<string, unknown>) => ({ op: "updateClip" as const, clipId: "panorama", patch });
    const turned = proposeChange(ctx, localUser(ctx), id, { autoApprove: true, description: "Turn the view to the right",
      ops: [update({ sphericalCamera: pose(90) })] }).change;
    expect(turned.state).toBe("approved");
    const crop = (fromVersion: string) => call("timeline_propose", { fromVersion, intent: "requested", autoApprove: true,
      description: "Crop the view", reason: "Keep the requested detail in the frame.",
      ops: [update({ transform: { cropLeft: 0.1 } })] });
    const stale = await crop(turned.toVersion);
    expect(stale.isError).toBe(true);
    expect(stale.content[0]).toMatchObject({ text: expect.stringContaining("stale_framing") });
    expect(ctx.repos.projects.header(id)!.head).toBe(turned.toVersion);

    const current = await call("timeline_frame", { version: turned.toVersion, times: [0.12, 0.72], width: 320 });
    expect(isBlue(await color(current))).toBe(true);
    const quieter = proposeChange(ctx, localUser(ctx), id, { autoApprove: true, description: "Lower the volume",
      ops: [update({ volume: 0.8 })] }).change;
    expect(quieter.state).toBe("approved");
    const cropped = await crop(quieter.toVersion);
    const cropAnswer = cropped.content.find(block => block.type === "text")!.text;
    expect(cropped.isError, cropAnswer).toBeFalsy();
    const { timeline } = await client.timeline(id, JSON.parse(cropAnswer).toVersion);
    expect(timeline.tracks[0]!.clips[0]).toMatchObject({ volume: 0.8, transform: { cropLeft: 0.1 }, sphericalCamera: pose(90) });
  } finally {
    memory.mockRestore();
    await editor.close();
  }
});

it("inspects and reframes previously imported tagged 360° footage without reimporting it", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Older panorama", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  const root = ctx.paths.media(id);
  const plain = join(root, "plain.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x160:r=25:d=1",
    "-c:v", "libx264", "-threads", "1", plain]);
  // Add a monoscopic full-sphere projection box to the AVC sample entry. The fixture's moov follows its media data.
  const mp4 = await readFile(plain);
  const box = (name: string, ...parts: Buffer[]) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + parts.reduce((sum, part) => sum + part.length, 0));
    header.write(name, 4, "ascii");
    return Buffer.concat([header, ...parts]);
  };
  const tag = box("sv3d", box("svhd", Buffer.alloc(4), Buffer.from("Scarlet test\0")),
    box("proj", box("prhd", Buffer.alloc(16)), box("equi", Buffer.alloc(20))));
  let start = 0, end = mp4.length;
  for (const name of ["moov", "trak", "mdia", "minf", "stbl", "stsd", "avc1"]) {
    while (start + 8 <= end && mp4.toString("ascii", start + 4, start + 8) !== name) {
      start += mp4.readUInt32BE(start);
    }
    if (start + 8 > end) throw new Error(`Missing MP4 box ${name}`);
    end = start + mp4.readUInt32BE(start);
    mp4.writeUInt32BE(end - start + tag.length, start);
    start += name === "stsd" ? 16 : 8;
  }
  const tagged = Buffer.concat([mp4.subarray(0, end), tag, mp4.subarray(end)]);
  await writeFile(join(root, "inspect.mp4"), tagged);
  await writeFile(join(root, "reframe.mp4"), tagged);
  expect((await probeMedia(join(root, "reframe.mp4"))).projection).toBe("equirectangular");
  for (const mediaId of ["inspect", "reframe", "plain"]) {
    ctx.repos.projects.putMedia(id, { id: mediaId, kind: "video", name: mediaId, path: `${mediaId}.mp4`,
      width: 320, height: 160, fps: 25, duration: 1, hasAudio: false }, "ready");
  }
  const timeline = emptyTimeline(id);
  timeline.tracks[0]!.clips = ["reframe", "plain"].map((mediaId, i) => makeMediaClip(mediaId, 0, 1, i, { id: mediaId }));
  const { version } = storeVersion(ctx, id, timeline, { parent: null });
  ctx.repos.projects.initializeHead(id, null, version);
  const request = (path: string, body?: object) => workspace.app.request(`/api/projects/${id}/${path}`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const inspect = (mediaId: string) => request(`media/${mediaId}/frame?sphericalCamera=90,0,0,60&w=320`);
  const pose = { yaw: 90, pitch: 0, roll: 0, fov: 60 };
  const reframe = (mediaId: string) => request("changes?summary=true", {
    description: "Reframed the shot", fromVersion: version, autoApprove: true,
    ops: [{ op: "updateClip", clipId: mediaId, patch: { sphericalCamera: pose } }],
  });
  const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  try {
    const opened = await client.projectInfo(id);
    expect(opened.project.media.find(media => media.id === "reframe")?.projection).toBeUndefined();
    const inspected = await inspect("inspect");
    expect(inspected.status).toBe(200);
    expect(inspected.headers.get("content-type")).toContain("image/jpeg");
    expect(ctx.repos.projects.getMedia("inspect")?.projection).toBe("equirectangular");
    const saved = await reframe("reframe");
    expect(saved.status, await saved.clone().text()).toBe(201);
    const { change } = await saved.json();
    const { timeline: reframed } = await client.timeline(id, change.toVersion);
    expect(reframed.tracks[0]!.clips[0]).toMatchObject({ sphericalCamera: pose });
    expect(ctx.repos.projects.getMedia("reframe")?.projection).toBe("equirectangular");
    for (const response of [await inspect("plain"), await reframe("plain")]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "unsupported_projection" } });
    }
    expect(ctx.repos.projects.listMedia(id).map(media => media.id).sort()).toEqual(["inspect", "plain", "reframe"]);
  } finally { memory.mockRestore(); }
});

it("keeps the synchronized presenter in the bottom right of the full dialogue draft and proposed cut", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("First cut", { width: 160, height: 96, fps: 25, audioChannels: 1 }));
  ctx.paths.ensureProject(id);
  const root = ctx.paths.media(id);
  const ffmpeg = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", ...args]).then(r => r.stdout);
  const video = ["-f", "lavfi", "-i"], encode = ["-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le"];
  const camera = join(root, "input-2.mov"), screen = join(root, "input-1.mov");
  // Shared, varying scratch sound gives audio_sync a measurable offset. The camera turns green at source 2s.
  await ffmpeg(...video, "color=red:s=160x96:r=25:d=4", ...video,
    "aevalsrc=sin(2*PI*440*t)*(0.35+0.25*sin(floor(t*25)^2*27)):s=48000:d=4",
    "-vf", "drawbox=c=lime:t=fill:enable='gte(t,2)'", ...encode, camera);
  await ffmpeg(...video, "color=blue:s=160x96:r=25:d=2.4", "-ss", "0.74", "-i", camera,
    "-map", "0:v", "-map", "1:a", "-af", "volume=0.5", "-t", "2.4", ...encode, screen);
  for (const [mediaId, path, duration] of [["m1-screen", "input-1.mov", 2.4], ["m2-camera", "input-2.mov", 4]] as const)
    ctx.repos.projects.putMedia(id, { id: mediaId, name: path, path, duration, kind: "video",
      hasAudio: true, hasAlpha: false, width: 160, height: 96, fps: 25 }, "ready");
  // The pass mode comes from the editor's explicit skill selection, as the composer sends it.
  const dialogue = ctx.repos.skills.select("name = 'dialogue-pass'")[0]!;
  const queued = createTask(ctx, { projectId: id, kind: "edit", agent: "codex", instruction: "/dialogue-pass",
    context: { mediaId: "m1-screen", skillIds: [dialogue.id] }, createdBy: { type: "human", name: "Editor" } });
  const startedAt = new Date().toISOString();
  // With a worker behind it, as a claim leaves it. The engine takes back a running task that has none.
  ctx.db.prepare("UPDATE tasks SET worker_seen_at = ? WHERE id = ?").run(startedAt, queued.id);
  const task = ctx.repos.tasks.put({ ...queued, state: "claimed", startedAt });
  const editor = new Client({ name: "test", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId: id, taskId: task.id, task, author: { type: "agent", name: "Codex" } });
  await server.connect(engineSide);
  await editor.connect(editorSide);
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await editor.callTool({ name, arguments: args }) as CallToolResult;
    const text = result.content.find(block => block.type === "text")?.text ?? "";
    expect(result.isError, text).toBeFalsy();
    return JSON.parse(text.split("\n\n").at(-1)!);
  }
  try {
    await call("project_get");
    const { secondaryStartRelativeToReference: offset } = await call("audio_sync", { referenceId: "m2-camera", secondaryId: "m1-screen" });
    expect(offset).toBeCloseTo(0.74, 4);
    const assembly = { intent: "requested", description: "Align and compose the two recordings",
      reason: "The selected screen recording and the presenter share the same speech.", ops: [
      { op: "addTrack", track: { id: "screen", kind: "video", name: "Selected screen" } },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m2-camera", 0, 4, 0, { id: "presenter" }) },
      { op: "addClip", trackId: "screen", clip: makeMediaClip("m1-screen", 0, 2.4, offset, { id: "desktop", volume: 0 }) },
    ] };
    const unframed = await call("timeline_propose", { ...assembly, intent: "suggestion" });
    expect(unframed.state).toBe("ready");
    const setup = await call("timeline_propose", { ...assembly, pictureLayout: { screenClipId: "desktop", cameraClipId: "presenter" } });
    expect(setup.state).toBe("approved");
    expect(setup.reason).toBe(assembly.reason);
    const edit = await call("dialogue_apply_cuts", { version: setup.toVersion, description: "Review two pauses", cuts: [
      { start: 1.2, end: 1.6, kind: "pause", decision: "review", reason: "Check the screen action.", summary: "Shortened the pause before the click." },
      { start: 1.76, end: 1.96, kind: "pause", decision: "review", reason: "Keep the presenter reaction?", summary: "Shortened the pause after the reaction." },
    ] });
    // While the editor auditions the first cut, the second undecided passage stays in the draft.
    const { draft } = await client.cutReview(edit.changes[0].id, [1]);
    expect(draft).toBeDefined();
    // Read on from the start. Jumping to a moment that is also a key picture starts AAC sound a packet too late, and which
    // pictures are key ones depends on the sections other previews left in the cache.
    const pcm = async (file: string, at: number) => ffmpeg("-i", file, "-ss", String(at), "-t", "0.05",
      "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-");
    async function renderFile(version: string, kind: "full" | "playback" | "segment", end: number) {
      const { render } = await client.requestRender(id, { version, kind, quality: "preview",
        range: kind === "full" ? undefined : { start: 0, end } });
      await expect.poll(async () => (await client.render(render.id)).render.state, { timeout: 15000 }).toBe("done");
      return join(ctx.paths.renders(id), (await client.render(render.id)).render.path!);
    }
    // Full preview MP4s include AAC priming. Compare the same preview path with a camera-only edit.
    const solo = storeVersion(ctx, id, timelineFromKeepRanges(id, "m2-camera", [{ start: 0, end: 4 }]), { parent: null });
    const cameraPreview = await renderFile(solo.version, "full", 4);
    const fullDraft = edit.changes[0].toVersion;
    for (const [version, kind, removed] of [[fullDraft, "full", .6], [fullDraft, "playback", .6], [draft!.version, "segment", .4]] as const) {
      const file = await renderFile(version, kind, 4 - removed);
      const frames = await ffmpeg("-i", file, "-map", "0:v", "-pix_fmt", "rgb24", "-f", "rawvideo", "-");
      const pixel = (t: number, x: number, y: number) => {
        const i = ((Math.round(t * 25) * 96 + y) * 160 + x) * 3;
        return [...frames.subarray(i, i + 3)].map(c => c > 180 ? 1 : 0);
      };
      const red = [1, 0, 0], green = [0, 1, 0], blue = [0, 0, 1];
      expect(pixel(.4, 60, 40)).toEqual(red);
      for (const [t, color] of [[1, red], [2.12 - removed, green]] as const) {
        expect(pixel(t, 60, 40)).toEqual(blue);
        expect(pixel(t, 140, 80)).toEqual(color);
        expect(pixel(t, 158, 80)).toEqual(blue);
      }
      expect(pixel(3.6 - removed, 60, 40)).toEqual(green);
      const source = await pcm(kind === "full" ? cameraPreview : camera, 2.12), actual = await pcm(file, 2.12 - removed);
      let error = 0, energy = 0;
      for (let i = 0; i < source.length; i += 2) {
        const sample = source.readInt16LE(i);
        error += (actual.readInt16LE(i) - sample) ** 2;
        energy += sample ** 2;
      }
      expect(error / energy).toBeLessThan(.015);
    }
  } finally { await editor.close(); }
});

async function ready(call: () => Promise<InspectionResult>) {
  let result = await call();
  if (result.state === "preparing") {
    for (const id of result.renderIds) {
      await expect.poll(async () => (await client.render(id)).render.state, { timeout: 15000 }).toBe("done");
    }
    result = await call();
  }
  if (result.state !== "ready") throw new Error("Preview was not reused");
  return result;
}

it("returns a memory warning from watch_video after one request and can deliver the same clip later", async () => {
  const editor = new Client({ name: "watch-memory", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, {
    projectId, workDir: directory, author: { type: "agent", name: "test" },
    capabilities: { files: true, videoFiles: true, images: true, audio: false, toolWaitSeconds: 120 },
  });
  const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
  const requests = vi.spyOn(ScarletClient.prototype, "watchClip");
  try {
    await server.connect(engineSide);
    await editor.connect(editorSide);
    const watch = () => editor.callTool({ name: "watch_video", arguments: { mediaId: "m", from: 0, to: 1 } });
    const blocked = await watch();
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toMatchObject([{ type: "text", text: expect.stringContaining("low_memory") }]);
    expect(requests).toHaveBeenCalledOnce();
    memory.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    workspace.ctx.renders.onMemoryChange();
    const ready = await watch();
    expect(ready.isError).toBeFalsy();
    expect(ready.content).toMatchObject([{ type: "text", text: expect.stringContaining(".mp4") }]);
  } finally {
    requests.mockRestore();
    memory.mockRestore();
    workspace.ctx.renders.onMemoryChange();
    await editor.close();
    await server.close();
  }
});

it("pauses source and edited sheets under memory pressure, drops abandoned reads and resumes the rest", async ({ signal: testSignal, onTestFinished }) => {
  const { ctx, app } = workspace;
  const lane = pictureLane(ctx);
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: true });
  const probe = vi.spyOn(pictureCopies, "previewCopyByTime");
  const left = new AbortController(), watching = new AbortController();
  // A timed-out request may never unwind its own finally block. Release
  // the shared workspace and its simulated pressure with the test itself.
  onTestFinished(() => {
    left.abort();
    watching.abort();
    limits.mockRestore();
    probe.mockRestore();
    ctx.renders.onMemoryChange();
  });
  const sheet = { from: 0.16, to: 1.76, count: 2 };
  const ask = (target: { mediaId: string } | { version: string }, signal = watching.signal) =>
    app.request(`/api/projects/${projectId}/contact-sheet`, {
      method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ ...sheet, ...target }), signal: AbortSignal.any([testSignal, signal]),
    });
  ctx.renders.onMemoryChange();
  const abandoned = ask({ mediaId: "m" }, left.signal);
  await vi.waitFor(() => expect(lane.queued).toBe(1));
  left.abort();
  expect((await abandoned).status).toBe(499);
  expect(lane.queued).toBe(0);
  // Interrupt the first real attempt at the copy check. An interrupted probe mustn't fall back to
  // a full-sized decode until a fresh reading gives the same request another turn.
  probe.mockImplementationOnce((_root, _media, _height, signal) =>
    new Promise((_, reject) => {
      signal!.throwIfAborted();
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
  // The edit can queue both stills on its own. Give the source probe
  // the first turn before admitting either edited frame.
  const source = ask({ mediaId: "m" });
  await vi.waitFor(() => expect(lane.queued).toBe(1));
  const edited = ask({ version: base });
  await vi.waitFor(() => expect(lane.queued).toBeGreaterThan(1));
  expect(probe).not.toHaveBeenCalled();
  expect((await app.request("/health")).status).toBe(200);
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  ctx.renders.onMemoryChange();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  ctx.renders.onMemoryChange();
  expect(probe.mock.calls[0]![3]?.aborted).toBe(true);
  await vi.waitFor(() => expect(lane.queued).toBeGreaterThan(0));
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  ctx.renders.onMemoryChange();
  for (const response of await Promise.all([source, edited])) {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: "ready", windows: [{ jpeg: expect.any(String) }] });
  }
  expect(probe).toHaveBeenCalledTimes(2);
  expect(lane.queued).toBe(0);
});

it("returns a cached source sheet with the actual scene change, and rejects invalid or cross-project windows", async () => {
  const sheet = () => client.contactSheet(projectId, { mediaId: "m", from: 0.4, to: 3.92, count: 6, mode: "scene" });
  const { windows: [w] } = await ready(sheet);
  expect(w).toMatchObject({ clock: "source", id: "m", columns: 3 });
  expect(w!.timestamps).toHaveLength(6);
  expect(w!.timestamps.some(t => Math.abs(t - 2.16) < 0.001)).toBe(true);
  expect(Buffer.from(w!.jpeg, "base64").subarray(0, 2)).toEqual(Buffer.from([255, 216]));
  const decodes = spawnStats.ffmpeg;
  await sheet();
  expect(spawnStats.ffmpeg).toBe(decodes);
  // The timeline scene detector must keep the transition even with an offset
  // start and an overlapping request drawn from its previously indexed frames.
  for (const from of [0.4, 0.8]) {
    const composite = await client.contactSheet(projectId, { version: base, from, to: 3.92, count: 6, mode: "scene" });
    expect(composite.state).toBe("ready");
    if (composite.state === "ready") expect(composite.windows[0]!.timestamps).toContain(2.16);
  }
  const other = workspace.ctx.repos.projects.insert(createProject("Other"));
  await expect(client.contactSheet(other.id, { mediaId: "m", from: 0, to: 1 })).rejects.toMatchObject({ status: 404 });
  await expect(client.contactSheet(projectId, { from: 0, to: 121 })).rejects.toMatchObject({ status: 400 });
});

it("doesn't render a long window of the edit to read its frames when they can't be drawn", async () => {
  const { ctx } = workspace;
  const tl = emptyTimeline(projectId);
  tl.tracks[0]!.clips = [makeMediaClip("m", 0, 4, 0, { id: "start" }), makeMediaClip("m", 0, 4, 200, { id: "end" })];
  const long = storeVersion(ctx, projectId, tl, { parent: base }).version;
  const before = ctx.repos.renders.select("project_id = ?", [projectId]).length;
  const undrawable = vi.spyOn(ctx.renders, "inspectionKey").mockReturnValue(undefined as never);
  try {
    await expect(client.contactSheet(projectId, { version: long, from: 0, to: 204, count: 6 }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("windows of up to 120 s") });
    expect(ctx.repos.renders.select("project_id = ?", [projectId])).toHaveLength(before);
  } finally { undrawable.mockRestore(); }
});

it("shows a brief local change alongside the early, late and exit pictures on the timeline clock", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Picture overview", { width: 640, height: 360, fps: 25 }));
  ctx.paths.ensureProject(id);
  const file = join(ctx.paths.media(id), "overview-page.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=640x360:r=25:d=5",
    "-vf", "drawbox=x=300:y=160:w=40:h=40:color=red:t=fill:enable='between(n,46,47)'", "-c:v", "libx264", "-threads", "1", file]);
  ctx.repos.projects.putMedia(id, { id: "overview-page", kind: "video", name: "Page", path: "overview-page.mp4",
    width: 640, height: 360, fps: 25, hasAudio: false, duration: 5 }, "ready");
  const tl = emptyTimeline(id);
  tl.tracks[0]!.clips = [makeMediaClip("overview-page", 0, 5, 0)];
  const { version } = storeVersion(ctx, id, tl, { parent: null });
  async function read(from: number, to: number, overview = true) {
    const r = await client.contactSheet(id, { from, to, version, count: 4, ...(overview && { overview: true }) });
    if (r.state !== "ready") throw new Error("Picture inspection queued a playable video.");
    return r.windows[0]!;
  }
  expect((await read(.4, 4.4, false)).columns).toBe(3);
  const row = await read(.4, 4.4);
  expect(row).toMatchObject({ columns: 4, timestamps: [1.36, 1.84, 3.44, 4.24] });
  const decodes = spawnStats.ffmpeg;
  expect(await read(.4, 4.4)).toEqual(row);
  expect(spawnStats.ffmpeg).toBe(decodes);
  expect(await read(.4, .44)).toMatchObject({ columns: 1, timestamps: [.4] });
  expect(await read(.41, .45)).toMatchObject({ columns: 1, timestamps: [.44] });
  expect((await read(2, 4)).timestamps).toEqual([2.48, 3, 3.52, 3.84]);
  // Read from a rendered segment with its own clock, shifted one frame to avoid the previous sheet.
  const render = ctx.renders.request({ projectId: id, version, kind: "segment", quality: "preview", range: { start: .2, end: 4.6 } });
  await expect.poll(() => ctx.repos.renders.get(render.id)?.state, { timeout: 10000 }).toBe("done");
  const cached = await read(.44, 4.44);
  expect(cached.timestamps).toEqual([1.4, 1.88, 3.48, 4.28]);
  for (const picture of [row, cached]) {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      { stdin: Buffer.from(picture.jpeg, "base64") });
    const width = 384 * 4 + 3 * 2;
    expect(stdout.length).toBe(width * 240 * 3);
    const red = (col: number) => stdout[3 * (108 * width + col * 386 + 192)]!;
    expect([0, 1, 2, 3].map(col => red(col) > 180)).toEqual([false, true, false, false]);
  }
});

it("shares full-rate composite activity pictures while preserving a two-frame screen change across blocks", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Activity coverage", { width: 640, height: 360, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  const file = join(ctx.paths.media(p.id), "screen.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=640x360:r=25:d=4",
    "-vf", "drawbox=x=300:y=150:w=12:h=12:color=white:t=fill:enable='between(n,50,51)'", "-c:v", "libx264", "-threads", "1", file]);
  ctx.repos.projects.putMedia(p.id, { id: "screen-short", kind: "video", name: "Screen", path: "screen.mp4",
    width: 640, height: 360, fps: 25, hasAudio: false, duration: 4 }, "ready");
  const tl = emptyTimeline(p.id);
  tl.tracks[0]!.clips = [makeMediaClip("screen-short", 0, 4, 0)];
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  const inspect = async (from: number, to: number, mode: "activity" | "uniform" | "scene") => {
    const r = await client.contactSheet(p.id, { from, to, version, mode, count: 6 });
    if (r.state !== "ready") throw new Error("Picture inspection queued a playable video.");
    return r.windows[0]!;
  };
  const original = await inspect(1.8, 2.6, "activity");
  expect(original.changedFrames).toBe(2);
  expect(original.timestamps).toEqual(expect.arrayContaining([2, 2.08]));
  const decodes = spawnStats.ffmpeg;
  const overlap = await inspect(1.84, 2.48, "activity");
  expect(overlap.changedFrames).toBe(2);
  expect(spawnStats.ffmpeg - decodes).toBe(1); // Only repack the selected frames.
  expect((await inspect(2.16, 2.48, "activity")).changedFrames).toBe(0);
  for (const mode of ["uniform", "scene"] as const) {
    const sheet = await inspect(0, 4, mode);
    expect(sheet.timestamps).toHaveLength(6);
    expect(sheet.timestamps[0]).toBe(0);
    expect(sheet.timestamps.at(-1)).toBe(3.96);
  }
  expect(ctx.repos.renders.select("project_id = ?", [p.id])).toHaveLength(0);

  const input = { projectId: p.id, version, kind: "segment" as const, quality: "preview" as const,
    range: { start: 1, end: 3 } };
  const render = ctx.renders.request(input);
  await expect.poll(() => ctx.repos.renders.get(render.id)?.state, { timeout: 10000 }).toBe("done");
  const done = ctx.repos.renders.get(render.id)!;
  const reference = await contactSheet(join(ctx.paths.renders(p.id), done.path!), { start: 0.6, end: 1.4 },
    { origin: 1, count: 6, mode: "uniform", fps: 25 });
  const before = spawnStats.ffmpeg;
  const cached = await inspect(1.6, 2.4, "uniform");
  expect(cached.timestamps).toEqual(reference.timestamps);
  expect(cached.jpeg).toBe(reference.jpeg);
  expect(spawnStats.ffmpeg - before).toBe(1);
  await runCapture(resolveFfmpeg(), ["-y", "-v", "error", "-f", "lavfi", "-i", "color=red:s=640x360:r=25:d=4",
    "-c:v", "libx264", "-threads", "1", file]);
  expect((await inspect(1.6, 2.4, "uniform")).jpeg).not.toBe(cached.jpeg);
  expect((await inspect(1.8, 2.6, "activity")).changedFrames).toBe(0);
});

it("draws the edit in its own colours on every kind of sheet", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Colours", { width: 1280, height: 720, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  // HD video is BT.709, and a sheet is a JPEG, which is read as BT.601.
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0x45CC2B:s=1280x720:r=25:d=2,format=gbrp",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2",
    join(ctx.paths.media(p.id), "green.mp4")]);
  ctx.repos.projects.putMedia(p.id, { id: "green", kind: "video", name: "Green", path: "green.mp4", hasAudio: false, duration: 2, fps: 25, width: 1280, height: 720 }, "ready");
  const tl = emptyTimeline(p.id);
  tl.tracks[0]!.clips = [makeMediaClip("green", 0, 2, 0)];
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  for (const mode of ["activity", "scene", "uniform"] as const) {
    const sheet = await client.contactSheet(p.id, { from: 0, to: 2, version, mode, count: 3 });
    if (sheet.state !== "ready") throw new Error("Picture inspection queued a playable video.");
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", "pipe:0", "-vf", "crop=16:16:200:80,scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      { stdin: Buffer.from(sheet.windows[0]!.jpeg, "base64") });
    expect(Math.max(...[69, 204, 43].map((value, i) => Math.abs(stdout[i]! - value))), `${mode}: ${[...stdout]}`).toBeLessThanOrEqual(4);
  }
});

it("shows the pictures right before and at a cut of the edit whose time is rounded", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Rounded cut", { width: 320, height: 180, fps: 30 }));
  ctx.paths.ensureProject(p.id);
  for (const color of ["red", "blue"]) {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=320x180:r=30:d=4`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1",
      join(ctx.paths.media(p.id), `${color}.mp4`)]);
    ctx.repos.projects.putMedia(p.id, { id: `rounded-${color}`, kind: "video", name: color, path: `${color}.mp4`, hasAudio: false, duration: 4, fps: 30, width: 320, height: 180 }, "ready");
  }
  const tl = emptyTimeline(p.id);
  tl.tracks[0]!.clips = [makeMediaClip("rounded-red", 0, 50 / 30, 0), makeMediaClip("rounded-blue", 0, 2, 50 / 30)];
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  // The cut is at 1.666667 s: the tools write it with three or four decimals.
  for (const focus of [1.667, 1.6667]) {
    const sheet = await client.contactSheet(p.id, { from: 0.667, to: 2.667, version, mode: "uniform", count: 6, focus });
    if (sheet.state !== "ready") throw new Error("Picture inspection queued a playable video.");
    expect(sheet.windows[0]!.timestamps.map(t => Math.round(t * 30))).toEqual(expect.arrayContaining([49, 50]));
  }
});

it("decodes a sheet's stills side by side, as many at a time as the picture lane has room for", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Stills together", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), join(ctx.paths.media(p.id), "sample.mp4"));
  ctx.repos.projects.putMedia(p.id, { id: "stills", kind: "video", name: "sample", path: "sample.mp4",
    hasAudio: true, duration: 4, fps: 25, width: 320, height: 180 }, "ready");
  const tl = emptyTimeline(p.id);
  tl.tracks[0]!.clips = [makeMediaClip("stills", 0, 4, 0)];
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  const lane = pictureLane(ctx), run = lane.run.bind(lane);
  let active = 0, peak = 0;
  const watched = vi.spyOn(lane, "run").mockImplementation((job, options) => run(async signal => {
    peak = Math.max(peak, ++active);
    try { return await job(signal); } finally { active--; }
  }, options));
  try {
    const sheet = await client.contactSheet(p.id, { from: 0, to: 4, version, mode: "uniform", count: 6 });
    if (sheet.state !== "ready") throw new Error("Picture inspection queued a playable video.");
    expect(sheet.windows[0]!.timestamps).toHaveLength(6);
    // One after another, six stills waited for six decodes while the lane's other slots stood empty.
    expect(peak).toBe(lane.slots);
  } finally { watched.mockRestore(); }
});

it("classifies and caches source voice activity only on an explicit speech analysis request", async () => {
  const wf = await client.waveform("m", 0, 1, 50);
  expect(wf.speechActivity).toBeUndefined();
  const speech = () => client.waveform("m", 0.4, 1.2, 40, true, true);
  const { speechActivity } = await speech();
  expect(speechActivity!.length).toBeGreaterThan(0);
  expect(speechActivity!.every(s => s.start >= 0.4 && s.end <= 1.2)).toBe(true);
  const decodes = spawnStats.ffmpeg;
  await speech();
  expect(spawnStats.ffmpeg).toBe(decodes);
  // A window someone asked for is read while the project's media work is paused: a running edit checks its joins with
  // these, and pausing the caching doesn't stop it.
  workspace.ctx.repos.projects.update(projectId, { mediaPaused: true });
  try {
    expect((await client.waveform("m", 1.2, 2, 40, true, true)).speechActivity).toBeInstanceOf(Array);
    // Another window is read from the recording's one decode, with no decode of its own.
    expect(spawnStats.ffmpeg).toBe(decodes);
    // A pass's inspection of a cut reads levels and voice in one request, which prepares a waveform that isn't
    // cached yet. The timeline's drawing asks for no voice, and its waveform waits for resume.
    for (const id of ["drawn", "inspected"]) workspace.ctx.repos.projects.putMedia(projectId, { id, kind: "video", name: id, path: "sample.mp4",
      hasAudio: true, duration: 4, fps: 25, width: 320, height: 180 }, "ready");
    await expect(client.waveform("drawn", 0, 1, 64)).rejects.toMatchObject({ status: 404 });
    const read = await client.waveform("inspected", 0, 1, 64, false, true);
    expect([read.rms?.length, Array.isArray(read.speechActivity)]).toEqual([64, true]);
  } finally { workspace.ctx.repos.projects.update(projectId, { mediaPaused: false }); }
});

it("accepts a full minute of speech analysis at a fractional source offset", async () => {
  const file = join(workspace.ctx.paths.media(projectId), "long.wav");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "572", file]);
  workspace.ctx.repos.projects.putMedia(projectId, { id: "long", kind: "audio", name: "Long",
    path: "long.wav", duration: 572, hasAudio: true }, "ready");
  const scan = (to: number) => client.waveform("long", 511.41, to, 50, false, true);
  expect(await scan(511.41 + 60)).toMatchObject({ speechActivity: [] });
  await expect(scan(571.42)).rejects.toMatchObject({ code: "bad_speech_range" });
});

it("accepts speech analysis up to the container duration when audio ends slightly earlier", async () => {
  const file = join(workspace.ctx.paths.media(projectId), "short-audio.wav");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "4", file]);
  // Container/video reports 4.15 s while the audio track is 4.00 s (150 ms shorter, beyond one 10 ms waveform bucket).
  workspace.ctx.repos.projects.putMedia(projectId, { id: "short-audio", kind: "video", name: "Short Audio",
    path: "short-audio.wav", duration: 4.15, hasAudio: true }, "ready");
  expect(await client.waveform("short-audio", 2, 4.15, 50, false, true)).toMatchObject({ speechActivity: [] });
  expect(await client.waveform("short-audio", 4.05, 4.15, 50, false, true)).toMatchObject({ speechActivity: [] });
  await expect(client.waveform("short-audio", 2, 4.5, 50, false, true)).rejects.toMatchObject({ code: "bad_speech_range" });
});

it("compares both original boundaries to the proposed join and auditions its rendered mix", async () => {
  const { ctx } = workspace;
  const { change } = proposeChange(ctx, localUser(ctx), projectId, { fromVersion: base, description: "Remove ramp",
    ops: [{ op: "rippleDelete", start: 1, end: 3 }] });
  const review = () => client.reviewCut(projectId, { changeId: change.id, handles: 0.8, includeAudio: true });
  const result = await ready(review);
  expect(result.windows.map(w => [w.label, w.focus, w.id])).toEqual([
    ["Before outgoing", 1, base], ["Before incoming", 3, base], ["After", 1, change.toVersion],
  ]);
  const edited = result.windows[2]!;
  expect(edited.timestamps).toEqual(expect.arrayContaining([0.96, 1]));
  expect(edited.events?.some(e => e.kind === "black")).toBe(true);
  expect(edited.events?.some(e => e.kind === "freeze")).toBe(true);
  expect(result.newEvents?.map(e => e.kind)).toContain("level-drop");
  expect(result.newEvents?.some(e => e.kind === "black" || e.kind === "freeze")).toBe(false);
  for (const w of result.windows) {
    const wav = Buffer.from(w.wav!, "base64");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  }
  const decodes = spawnStats.ffmpeg;
  await review();
  expect(spawnStats.ffmpeg).toBe(decodes);
  expect(ctx.repos.projects.header(projectId)?.head).toBe(base);
});

it("finds a newly black composite and can inspect an unapproved version directly", async () => {
  const { ctx } = workspace;
  const { change } = proposeChange(ctx, localUser(ctx), projectId, { fromVersion: base, description: "Hide picture",
    ops: [{ op: "updateClip", clipId: "v", patch: { opacity: 0 } }] });
  const result = await ready(() => client.reviewCut(projectId, { changeId: change.id, handles: 1 }));
  expect(result.newEvents?.some(e => e.kind === "black")).toBe(true);
  expect(result.windows.every(w => !w.wav)).toBe(true);
  const { windows: [sheet] } = await ready(() => client.contactSheet(projectId,
    { from: 0.4, to: 1.4, version: change.toVersion, focus: 1 }));
  expect(sheet).toMatchObject({ clock: "timeline", id: change.toVersion });
  expect(sheet!.timestamps).toEqual(expect.arrayContaining([0.96, 1]));
});

it("refreshes changed filmstrip frames and reuses unaffected pictures across same-duration edits", async () => {
  const { ctx } = workspace;
  const { change } = proposeChange(ctx, localUser(ctx), projectId, { fromVersion: base, description: "Cover the first second",
    ops: [{ op: "addClip", trackId: "v1", clip: { kind: "color", id: "cover", color: "red", timelineIn: 0, timelineOut: 1 } }] });
  const getFrame = async (version: string, frame: number, view: "strip" | "hover" | "monitor" = "strip") => {
    const url = client.fileUrl(`/projects/${projectId}/versions/${version}/frame`) + `&frame=${frame}` + (view === "monitor" ? "&view=monitor" : view === "hover" ? "&w=640" : "");
    const response = await workspace.app.request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    return Buffer.from(await response.arrayBuffer());
  };
  const before = await getFrame(base, 12);
  const beforeCover = spawnStats.ffmpeg;
  const after = await getFrame(change.toVersion, 12);
  expect(spawnStats.ffmpeg).toBeGreaterThan(beforeCover);
  expect(after.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
  expect(after.equals(before)).toBe(false);
  const hover = await getFrame(change.toVersion, 12, "hover");
  expect(hover.equals(after)).toBe(false);
  expect(await getFrame(change.toVersion, 12, "hover")).toEqual(hover);
  const selected = await getFrame(change.toVersion, 12, "monitor");
  expect(selected.equals(after)).toBe(false);
  expect(await getFrame(change.toVersion, 12, "monitor")).toEqual(selected);
  // Frame 45 is beyond the one-second cover. Neither the first read of the new
  // version nor a repeat read should start a decoder for this identical picture.
  const unchanged = await getFrame(base, 45);
  const decodes = spawnStats.ffmpeg;
  expect(await getFrame(change.toVersion, 45)).toEqual(unchanged);
  expect(spawnStats.ffmpeg).toBe(decodes);
  expect(await getFrame(change.toVersion, 45)).toEqual(unchanged);
  expect(spawnStats.ffmpeg).toBe(decodes);
});

it("composites an available source proxy for uncached cut frames and recovers from a damaged proxy", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Preview frames", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  const root = ctx.paths.media(p.id);
  const asset = ctx.repos.projects.putMedia(p.id, { id: "preview-frame-source", kind: "video", name: "Camera", path: "source.mp4",
    width: 320, height: 180, fps: 25, hasAlpha: false, duration: 4, previewClock: { startPts: 0, frameRate: "25/1" } }, "ready");
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), join(root, asset.path));
  const { local } = await previewIdentity(root, asset);
  const proxy = join(ctx.paths.proxies(p.id), `cached-${local}.mp4`);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=4",
    "-c:v", "libx264", "-threads", "1", proxy]);
  const project = ctx.repos.projects.get(p.id)!;
  const tl = timelineFromKeepRanges(p.id, asset.id, [{ start: 0, end: 3 }]);
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  const frame = async (i: number) => {
    const response = await workspace.app.request(client.fileUrl(`/projects/${p.id}/versions/${version}/frame`) + "&frame=" + i);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };
  const expected = (i: number, useProxy: boolean) => renderTimelineFrame(project, tl, { start: i / 25, end: (i + 1) / 25 },
    root, undefined, 160, useProxy ? { pictureSource: async () => ({ file: proxy, start: 0 }) } : undefined);
  expect(await frame(4)).toEqual(await expected(4, true));
  await writeFile(proxy, "damaged");
  expect(await frame(5)).toEqual(await expected(5, false));
});

it("reads a cut's pictures from the originals when a preview copy goes missing before it is read, and logs that once", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Evicted copy", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  const root = ctx.paths.media(p.id);
  const asset = ctx.repos.projects.putMedia(p.id, { id: "evicted-copy-source", kind: "video", name: "Camera", path: "source.mp4",
    width: 320, height: 180, fps: 25, hasAlpha: false, duration: 4, previewClock: { startPts: 0, frameRate: "25/1" } }, "ready");
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), join(root, asset.path));
  const project = ctx.repos.projects.get(p.id)!;
  const tl = timelineFromKeepRanges(p.id, asset.id, [{ start: 0, end: 3 }]);
  const { version } = storeVersion(ctx, p.id, tl, { parent: null });
  // The copy was there when it was chosen and is gone by the time ffmpeg opens it, as one evicted for space is.
  const copies = vi.spyOn(pictureCopies, "previewPictures").mockReturnValue(async () => ({ file: join(root, "evicted.mp4"), start: 0 }));
  const lines: string[] = [], log = ctx.log;
  ctx.log = line => lines.push(line);
  try {
    const frame = async (i: number) => {
      const response = await workspace.app.request(client.fileUrl(`/projects/${p.id}/versions/${version}/frame`) + "&frame=" + i);
      expect(response.status).toBe(200);
      return Buffer.from(await response.arrayBuffer());
    };
    const original = (i: number) => renderTimelineFrame(project, tl, { start: i / 25, end: (i + 1) / 25 }, root, undefined, 160);
    expect(await frame(4)).toEqual(await original(4));
    expect(await frame(5)).toEqual(await original(5));
    const { windows: [sheet] } = await ready(() => client.contactSheet(p.id, { from: 0, to: 1, version }));
    expect(sheet).toMatchObject({ clock: "timeline", id: version });
    expect(sheet!.timestamps.length).toBeGreaterThan(0);
    // Each reader says it went back to the originals, and why, once for all the pictures that took.
    expect(lines.filter(line => line.startsWith("[render] frame_fallback") || line.includes("again from the originals"))).toEqual([
      `[render] frame_fallback project=${p.id} version=${version} reason=decode_retry frame=4`,
      expect.stringMatching(new RegExp(`^\\[inspection\\] reading ${version} again from the originals on the CPU: .+`)),
    ]);
  } finally { ctx.log = log; copies.mockRestore(); }
});

it("measures how much of a source window's picture changes and when, once per window", async () => {
  const { ctx } = workspace;
  // A still grey screen: a small box appears at 1 s, another at 2 s, and the whole picture goes black at 3 s.
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=25:d=4", "-vf",
    "drawbox=x=20:y=20:w=32:h=18:color=white:t=fill:enable='gte(t,1)',drawbox=x=200:y=120:w=32:h=18:color=white:t=fill:enable='gte(t,2)'," +
    "drawbox=color=black:t=fill:enable='gte(t,3)'", "-c:v", "libx264", "-qp", "0", "-threads", "1", join(ctx.paths.media(projectId), "still.mp4")]);
  ctx.repos.projects.putMedia(projectId, { id: "still", kind: "video", name: "Still screen", path: "still.mp4",
    hasAudio: false, duration: 4, fps: 25, width: 320, height: 180 }, "ready");
  const measure = () => client.pictureActivity(projectId, { windows: [{ mediaId: "still", from: 0.4, to: 3.6 }, { mediaId: "still", from: 1.4, to: 1.9 }] });
  const { windows: [whole, quiet] } = await measure();
  expect(whole).toMatchObject({ mediaId: "still", from: 0.4, to: 3.6, changedFrames: 3, frames: 80 });
  expect(whole!.typicalArea).toBeGreaterThan(0.005);
  expect(whole!.typicalArea).toBeLessThan(0.03);
  expect(whole!.largestArea).toBeGreaterThan(0.95);
  expect(whole!.largestAt).toBeCloseTo(3, 2);
  expect(whole!.lastChangeAt).toBeCloseTo(3, 2);
  expect(quiet).toEqual({ mediaId: "still", from: 1.4, to: 1.9, changedFrames: 0, frames: 13 });
  const decodes = spawnStats.ffmpeg;
  await measure();
  expect(spawnStats.ffmpeg).toBe(decodes);
  await expect(client.pictureActivity(projectId, { windows: [{ mediaId: "still", from: 3, to: 5 }] })).rejects.toMatchObject({ status: 400 });
  await expect(client.pictureActivity(projectId, { windows: [{ mediaId: "nope", from: 0, to: 1 }] })).rejects.toMatchObject({ status: 404 });
});

it("reads a source sheet from its preview copy in source seconds, and from the original once the copy is damaged", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Preview sheets", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  const root = ctx.paths.media(p.id);
  const asset = ctx.repos.projects.putMedia(p.id, { id: "sheet-source", kind: "video", name: "Screen", path: "source.mp4",
    width: 320, height: 180, fps: 25, hasAlpha: false, duration: 4, previewClock: { startPts: 0, frameRate: "25/1", videoStart: 0 } }, "ready");
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), join(root, asset.path));
  const { local } = await previewIdentity(root, asset);
  // A blue copy shows which file the sheet came from. Its one faint step counts only at the copy threshold.
  const proxy = join(ctx.paths.proxies(p.id), `cached-${local}.mp4`);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=4",
    "-vf", "format=yuv420p,geq=lum='p(X,Y)+20*gte(T,2)':cb='p(X,Y)':cr='p(X,Y)'", "-c:v", "libx264", "-qp", "0", "-threads", "1", proxy]);
  const window = { start: 0.4, end: 3.6 };
  const sheet = async () => {
    const result = await client.contactSheet(p.id, { mediaId: asset.id, from: window.start, to: window.end, count: 6, mode: "activity" });
    if (result.state !== "ready") throw new Error("Sheet still preparing");
    return result.windows[0]!;
  };
  const direct = (file: string, over: { activityThreshold?: number; decoder?: "cuda" | "videotoolbox" } = {}) =>
    contactSheet(file, window, { origin: 0, fps: 25, count: 6, mode: "activity", sourceWidth: 320, ...over });
  const fromCopy = await sheet();
  expect(fromCopy).toMatchObject({ clock: "source", id: asset.id, range: window, jpeg: (await direct(proxy, { activityThreshold: PREVIEW_COPY_ACTIVITY_THRESHOLD })).jpeg, changedFrames: 1 });
  expect(fromCopy.timestamps[0]).toBeCloseTo(0.4, 6);
  await writeFile(proxy, "damaged");
  const fromOriginal = await sheet();
  // The engine decodes an original on the GPU when there is one, and a GPU's pixels can differ from the CPU's by a
  // rounding step. Read the comparison the same way, so the sheet is told apart by its source alone.
  const original = await direct(join(root, asset.path), { decoder: await pictureDecoder(ctx.settings().render.hwaccel) });
  expect(fromOriginal.jpeg).toBe(original.jpeg);
  expect(fromOriginal.changedFrames).toBe(original.changedFrames);
});

async function frameBrightness(file: string, time: number) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", String(time), "-i", file,
    "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "gray", "-an", "-f", "rawvideo", "-"]);
  expect(stdout).toHaveLength(1);
  return stdout[0]!;
}

it("seeks the same picture in a 29.97 fps proxy chunk whose audio starts before its first frame", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Chunk clock"));
  ctx.paths.ensureProject(p.id);
  const root = ctx.paths.media(p.id), file = join(root, "clock.mp4");
  const fps = 30000 / 1001;
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "nullsrc=s=96x54:r=30000/1001:d=33,geq=lum='16+mod(N*37,210)':cb=128:cr=128",
    "-f", "lavfi", "-i", "sine=sample_rate=48000:d=33", "-c:v", "libx264", "-threads", "1", "-crf", "0", "-c:a", "aac", file]);
  const asset = ctx.repos.projects.putMedia(p.id, { id: "clock", name: "Clock", path: "clock.mp4", kind: "video",
    width: 96, height: 54, fps, hasAlpha: false, hasAudio: true, previewClock: { frameRate: "30000/1001", startPts: 0 } }, "ready");
  const { local, legacyKeys } = await previewIdentity(root, asset);
  const oldDir = join(ctx.paths.proxies(p.id), "source-" + legacyKeys[0]);
  await mkdir(oldDir);
  await writeFile(join(oldDir, "v1-54-3.mp4"), "Old range with unknown frame synchronization");
  expect(await previewPictures(root)(asset, 26.5, 26.6, 54)).toBeUndefined();
  const chunks = join(ctx.paths.proxies(p.id), "source-" + local);
  await mkdir(chunks);
  const proxy = join(chunks, "v1-54-3.mp4");
  await makeProxy(file, proxy, { range: { start: 24, end: 32 }, height: 54 });
  const picture = await previewPictures(root)(asset, 26.5, 26.5 + 1 / fps, 54);
  expect(picture?.file).toBe(proxy);
  for (const time of [24.06, 26.44, 26.46, 26.48, 26.5, 26.52, 26.54, 31.98]) {
    expect(Math.abs(await frameBrightness(file, time) - await frameBrightness(proxy, time - picture!.start))).toBeLessThan(4);
  }
});

it.each([0.021, 0.217])("maps complete proxies to a recording with a %ss audio lead", async lead => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Legacy source origin"));
  ctx.paths.ensureProject(p.id);
  const root = ctx.paths.media(p.id), file = join(root, "camera.mp4");
  const fps = 30000 / 1001;
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "nullsrc=s=96x54:r=30000/1001:d=2,geq=lum='16+mod(N*37,210)':cb=128:cr=128",
    "-f", "lavfi", "-i", "sine=sample_rate=48000:d=2.5", "-vf", `settb=1/90000,setpts=PTS+${Math.round(lead * 90000)}`, "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000",
    "-c:v", "libx264", "-threads", "1", "-crf", "0", "-c:a", "aac", file]);
  const asset = ctx.repos.projects.putMedia(p.id, { id: "legacy-origin-" + lead, name: "Camera", path: "camera.mp4", kind: "video",
    width: 96, height: 54, fps, hasAlpha: false, hasAudio: true }, "ready");
  const { local, legacyKeys } = await previewIdentity(root, asset);
  const proxy = join(ctx.paths.proxies(p.id), `cached-${local}.mp4`);
  const legacy = join(ctx.paths.proxies(p.id), `cached-${legacyKeys[0]}.mp4`);
  const resolve = () => previewPictures(root)(asset, 0.7, 0.9, 54);
  async function check(fileToUse: string) {
    const picture = await resolve();
    expect(picture?.file).toBe(fileToUse);
    for (const t of [.70, .72, .74, .76]) {
      expect(Math.abs(await frameBrightness(file, t) - await frameBrightness(fileToUse, t - picture!.start))).toBeLessThan(4);
    }
    return picture!.start;
  }
  // Old complete encodes can have either rounded first PTS or extra leading pictures.
  const oldEncode = (filters: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", file, ...filters,
    "-fps_mode", "passthrough", "-c:v", "libx264", "-threads", "1", "-crf", "18", "-c:a", "copy", legacy]);
  await oldEncode([]);
  expect(Math.abs(await check(legacy))).toBeGreaterThan(.001);
  // An older FFmpeg encode can duplicate the opening and drop the tail at the same total count.
  await oldEncode(["-vf", "fps=30000/1001:start_time=0", "-frames:v", "60"]);
  expect(await resolve()).toBeUndefined();
  await makeProxy(file, proxy, { height: 54 });
  await check(proxy);
});

it("shares media metadata across strip samples and reloads it after media changes", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Strip inputs", { width: 320, height: 180, fps: 25 }));
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [{ kind: "color", id: "background", timelineIn: 0, timelineOut: 2, enabled: true, color: "black", opacity: 1 }];
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const load = vi.spyOn(ctx.repos.projects, "listMedia");
  try {
    const frame = async (i: number) => {
      const res = await workspace.app.request(client.fileUrl(`/projects/${project.id}/versions/${version}/frame`) + "&frame=" + i);
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    };
    await Promise.all([frame(2), frame(4), frame(6)]);
    expect(load).toHaveBeenCalledTimes(1);
    ctx.repos.projects.putMedia(project.id, { id: "added", name: "New source", path: "new.mp4", kind: "video" }, "ready");
    await frame(6);
    expect(load).toHaveBeenCalledTimes(2);
  } finally { load.mockRestore(); }
});

it("revalidates completed previews and JPEGs after source bytes change without a catalog edit", async () => {
  const { ctx } = workspace;
  const p = ctx.repos.projects.insert(createProject("Mutable media", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(p.id);
  const source = join(ctx.paths.media(p.id), "source.mp4");
  const replacement = join(ctx.paths.media(p.id), "new.mp4");
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), source);
  ctx.repos.projects.putMedia(p.id, { id: "mutable", kind: "video", name: "Mutable", path: "source.mp4", duration: 4, fps: 25 }, "ready");
  const timeline = emptyTimeline(p.id);
  timeline.tracks[0]!.clips = [makeMediaClip("mutable", 0, 2, 0)];
  const { version } = storeVersion(ctx, p.id, timeline, { parent: null });
  ctx.repos.projects.initializeHead(p.id, null, version);
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, output) => { await copyFile(source, output); });
  try {
    const render = ctx.renders.request({ projectId: p.id, version, kind: "full", quality: "preview", range: null });
    await Promise.all([...ctx.pending]);
    const lookup = () => client.renders(p.id, { kind: "full", version });
    expect((await lookup()).renders.map(r => r.id)).toContain(render.id);
    const url = client.fileUrl(`/projects/${p.id}/versions/${version}/frame`) + "&frame=12&format=320x180@25";
    const first = await workspace.app.request(url);
    const etag = first.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    expect(first.headers.get("Cache-Control")).toContain("no-cache");
    const original = Buffer.from(await first.arrayBuffer());
    const revalidate = () => workspace.app.request(url, { headers: { "If-None-Match": etag } });
    expect((await revalidate()).status).toBe(304);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=2",
      "-c:v", "libx264", "-threads", "1", replacement]);
    await rename(replacement, source);
    expect((await lookup()).renders.map(r => r.id)).not.toContain(render.id);
    expect((await client.render(render.id)).render.state).toBe("done");
    const latest = await revalidate();
    expect(latest.status).toBe(200);
    expect(latest.headers.get("ETag")).not.toBe(etag);
    expect(Buffer.from(await latest.arrayBuffer())).not.toEqual(original);
  } finally { encode.mockRestore(); }
});

it("samples a previously watched section at its local frame time for scrubbing", async () => {
  const { ctx } = workspace;
  const timeline = emptyTimeline(projectId);
  timeline.tracks[0]!.clips.push(makeMediaClip("m", 0, 30, 0));
  const { version } = storeVersion(ctx, projectId, timeline, { parent: base });
  const range = { start: 10, end: 20 };
  const input = { projectId, version, range, kind: "playback" as const, quality: "preview" as const };
  const file = join(ctx.paths.media(projectId), "sample.mp4");
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, output) => {
    await copyFile(file, output);
  });
  try { ctx.renders.request(input); await Promise.all([...ctx.pending]); }
  finally { encode.mockRestore(); }
  const url = client.fileUrl(`/projects/${projectId}/versions/${version}/frame`) + "&frame=265";
  const response = await workspace.app.request(url);
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(await extractFrame(file, 15.5 / 25, { width: 160, fps: 25 }));
});

it("samples a completed preview once per strip and refuses it for another timeline version", async () => {
  const { ctx } = workspace;
  const { change } = proposeChange(ctx, localUser(ctx), projectId, { fromVersion: base, description: "Cover the picture",
    ops: [{ op: "addClip", trackId: "v1", clip: { kind: "color", id: "red-strip", color: "red", timelineIn: 0, timelineOut: 4 } }] });
  async function preview(version: string) {
    const { render } = await client.requestRender(projectId, { kind: "full", quality: "preview", version });
    await expect.poll(async () => (await client.render(render.id)).render.state, { timeout: 10000 }).toBe("done");
    return render.id;
  }
  const strip = (id: string, version: string, frames = "3,12,75", layout = "source-aspect") =>
    workspace.app.request(client.fileUrl(`/renders/${id}/filmstrip`) + `&version=${version}&frames=${frames}&layout=${layout}`);
  const old = await preview(base);
  const cached = await strip(old, base);
  expect(cached.status).toBe(200);
  const picture = Buffer.from(await cached.arrayBuffer());
  const calls = spawnStats.ffmpeg;
  expect(Buffer.from(await (await strip(old, base)).arrayBuffer())).toEqual(picture);
  expect(spawnStats.ffmpeg).toBe(calls);
  expect(Buffer.from(await (await strip(old, base, "3,12,75", "16:9")).arrayBuffer())).not.toEqual(picture);
  expect((await strip(old, change.toVersion)).status).toBe(404);
  expect((await strip(old, base, "100000")).status).toBe(400);
  const current = await strip(await preview(change.toVersion), change.toVersion);
  expect(current.status).toBe(200);
  expect(Buffer.from(await current.arrayBuffer())).not.toEqual(picture);
});

it("draws the strip of iPhone HDR footage from a finished preview as bright as its single stills", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Phone footage", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  const root = ctx.paths.media(id), make = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", ...args]);
  // A mid grey from the phone, and an ordinary one from a screen recording: only the phone's is lifted in a still.
  await make("-f", "lavfi", "-i", "nullsrc=s=320x180:r=25:d=2,format=yuv420p10le,geq=lum=600:cb=512:cr=512,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67",
    "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", join(root, "phone.mkv"));
  await make("-f", "lavfi", "-i", "color=c=0x606060:s=320x180:r=25:d=2,format=yuv420p", "-c:v", "libx264", "-threads", "1", join(root, "desk.mp4"));
  const video = { kind: "video" as const, hasAudio: false, hasAlpha: false, duration: 2, fps: 25, width: 320, height: 180 };
  ctx.repos.projects.putMedia(id, { ...video, id: "phone", name: "Phone", path: "phone.mkv",
    color: { hdr: "hlg", sdrLook: "iphone", primaries: "bt2020", transfer: "arib-std-b67" } } as MediaAsset, "ready");
  ctx.repos.projects.putMedia(id, { ...video, id: "desk", name: "Desk", path: "desk.mp4" }, "ready");
  // The phone's picture as it is, closer in, the screen, and the phone's with the screen inset over it.
  const timeline = emptyTimeline(id);
  timeline.tracks[0]!.clips = [makeMediaClip("phone", 0, 1, 0), makeMediaClip("phone", 1, 2, 1, { transform: { scale: 1.2, x: 0, y: 0 } }),
    makeMediaClip("desk", 0, 1, 2), makeMediaClip("phone", 0, 1, 3)];
  timeline.tracks.push({ ...timeline.tracks[0]!, id: "inset", name: "Inset",
    clips: [makeMediaClip("desk", 1, 2, 3, { transform: { scale: 0.3, x: 0.3, y: 0.3 } })] });
  const { version } = storeVersion(ctx, id, timeline, { parent: null });
  ctx.repos.projects.initializeHead(id, null, version);
  const { render } = await client.requestRender(id, { kind: "full", quality: "preview", version });
  await expect.poll(async () => (await client.render(render.id)).render.state, { timeout: 20_000 }).toBe("done");
  const samples = [12, 37, 62, 87];
  const greys = async (path: string, params: string, cells: number) => {
    const response = await workspace.app.request(client.fileUrl(path) + params);
    expect(response.status).toBe(200);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
      { stdin: Buffer.from(await response.arrayBuffer()) });
    return Array.from({ length: cells }, (_, i) => stdout[45 * 160 * cells + 160 * i + 60]!);
  };
  const stills = (await Promise.all(samples.map(frame => greys(`/projects/${id}/versions/${version}/frame`, `&frame=${frame}`, 1)))).flat();
  const strip = await greys(`/renders/${render.id}/filmstrip`, `&version=${version}&frames=${samples}&layout=source-aspect`, 4);
  const plain = await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", "0.5", "-i", join(ctx.paths.renders(id), (await client.render(render.id)).render.path!),
    "-frames:v", "1", "-vf", "scale=out_range=pc,format=gray", "-f", "rawvideo", "pipe:1"]);
  // The still is lifted from the movie's own grey, or this would pass with no lift at all.
  expect(stills[0]! - plain.stdout[90 * 320 + 120]!).toBeGreaterThan(5);
  for (const i of [0, 1, 2]) expect(Math.abs(strip[i]! - stills[i]!), `sample ${samples[i]}: strip ${strip}, stills ${stills}`).toBeLessThanOrEqual(2);
  // A lift of the whole picture would be wrong for the screen in the corner, so a mixed one stays as the movie has it.
  expect(Math.abs(strip[3]! - plain.stdout[90 * 320 + 120]!)).toBeLessThanOrEqual(2);
}, 60_000);

it("auditions only a short audio range from the selected project before any edit", async () => {
  const request = { mediaId: "m", from: 0.5, to: 1 };
  const wav = Buffer.from((await client.sourceAudio(projectId, request)).wav, "base64");
  expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
  expect(wav.readUInt32LE(40)).toBe(16000);
  const other = workspace.ctx.repos.projects.insert(createProject("Other mic"));
  await expect(client.sourceAudio(other.id, request)).rejects.toMatchObject({ status: 404 });
  await expect(client.sourceAudio(projectId, { ...request, to: 4.5 })).rejects.toMatchObject({ status: 400 });
  await expect(client.sourceAudio(projectId, { ...request, to: 9 })).rejects.toMatchObject({ status: 400 });
});

it("reviews and undoes a batch of framing-only plans as one change", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Reframe both shots", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), join(ctx.paths.media(id), "shots.mp4"));
  ctx.repos.projects.putMedia(id, { id: "shots", kind: "video", name: "Shots", path: "shots.mp4",
    hasAudio: true, duration: 4, fps: 25, width: 320, height: 180 }, "ready");
  const original = emptyTimeline(id);
  original.tracks[0]!.clips = [makeMediaClip("shots", 0, 2, 0, { id: "a" }), makeMediaClip("shots", 2, 4, 2, { id: "b" })];
  const version = storeVersion(ctx, id, original, { parent: null }).version;
  ctx.repos.projects.initializeHead(id, null, version);
  const editor = new Client({ name: "test", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId: id, author: { type: "agent", name: "Editor" }, fetch: fetchFromWorkspace });
  await server.connect(engineSide);
  await editor.connect(editorSide);
  try {
    const propose = async () => await editor.callTool({ name: "timeline_propose", arguments: {
      description: "Framed both shots", reason: "Make each detail fill the picture.", intent: "suggestion", fromVersion: version,
      framing: [
        { mediaId: "shots", framings: [{ at: 0, show: [0, 0, 50, 50], over: 0 }], to: 2 },
        { mediaId: "shots", framings: [{ at: 2, show: [50, 50, 100, 100], over: 0 }], to: 4 },
      ],
    } }) as CallToolResult;
    // With no area on record it is saved as asked, each stretch named as unchecked; it was refused until 2026-12-13.
    const unchecked = await propose();
    const asked = JSON.parse(unchecked.content.find(block => block.type === "text")?.text ?? "{}");
    expect(unchecked.isError, JSON.stringify(asked)).toBeFalsy();
    expect(asked.noAreaUnanswered).toMatchObject([{ mediaId: "shots", from: 0, to: 4 }]);
    expect(asked.noAreaUnansweredNext).toContain("screen_area");
    await client.rejectChange(asked.changeId);
    await editor.callTool({ name: "media_frame", arguments: { mediaId: "shots", t: .05, width: 320 } });
    await editor.callTool({ name: "screen_area", arguments: { mediaId: "shots", set: [{ at: .05, area: [0, 0, 100, 100] }] } });
    const proposal = await propose();
    const text = proposal.content.find(block => block.type === "text")?.text ?? "";
    expect(proposal.isError, text).toBeFalsy();
    const saved = JSON.parse(text);
    expect((await client.changes(id)).changes.filter(change => change.id !== asked.changeId)).toMatchObject([{ id: saved.changeId, fromVersion: version, state: "ready" }]);
    expect(ctx.repos.projects.header(id)!.head).toBe(version);
    await client.approveChange(saved.changeId);
    const { timeline } = await client.timeline(id);
    expect(timeline.tracks[0]!.clips).toMatchObject([
      { id: "a", transform: { cropRight: .5 } }, { id: "b", transform: { cropLeft: .5 } },
    ]);
    await client.historyEdit(id, timeline.version, "revert", timeline.version, "main");
    expect((await client.timeline(id)).timeline.tracks).toEqual(original.tracks);
  } finally { await editor.close(); }
});

it("requires another look before framing a shot whose overlay changed sides", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Framing", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  const file = join(ctx.paths.media(id), "camera.mp4");
  await copyFile(join(ctx.paths.media(projectId), "sample.mp4"), file);
  await writeFile(join(ctx.paths.media(id), "card.jpg"), await extractFrame(file, .4, { width: 320 }));
  ctx.repos.projects.putMedia(id, { id: "camera", name: "Camera", path: "camera.mp4", kind: "video",
    width: 320, height: 180, fps: 25, duration: 4, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(id, { id: "card", name: "Card", path: "card.jpg", kind: "graphic",
    width: 320, height: 180, duration: 2, hasAudio: false }, "ready");
  const position = (x: number) => ({ x, y: 0, scale: .4, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
  const timeline = emptyTimeline(id);
  timeline.tracks[0]!.clips = [makeMediaClip("camera", 0, 4, 0, { id: "shot" })];
  timeline.tracks.push({ kind: "video", id: "cards", name: "Cards", hidden: false, muted: false,
    clips: [makeMediaClip("card", 0, 2, 1, { id: "overlay", volume: 0, transform: position(.25) })] });
  const version = storeVersion(ctx, id, timeline, { parent: null }).version;
  ctx.repos.projects.initializeHead(id, null, version);
  const queued = createTask(ctx, { projectId: id, kind: "edit", agent: ctx.settings().defaultAgent,
    instruction: "Frame the presenter beside the card.", createdBy: { type: "human", name: "Editor" } });
  const { host } = await client.registerHost({ name: "Framing", platform: "test", agents: [{ id: queued.agent, installed: true }] });
  const task = claimTask(ctx, host, queued.id)!;
  const editor = new Client({ name: "test", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId: id, task, taskId: task.id, author: { type: "agent", name: "Editor" }, fetch: fetchFromWorkspace });
  await server.connect(engineSide);
  await editor.connect(editorSide);
  const call = async (name: string, args: Record<string, unknown>) => await editor.callTool({ name, arguments: args }) as CallToolResult;
  const text = (result: CallToolResult) => result.content.find(block => block.type === "text")?.text ?? "";
  async function checked(name: string, args: Record<string, unknown>) {
    const result = await call(name, args);
    expect(result.isError, text(result)).toBeFalsy();
    return result;
  }
  const framing = (left: number) => ({ mediaId: "camera", trackId: "v1", intent: "requested", to: 3,
    framings: [{ at: 1, show: [left, 12.5, left + 75, 87.5], over: 0 }], reason: "Leave room beside the presenter for the card." });
  const look = { times: [1.6], width: 320 };
  const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  try {
    await checked("media_frame", { mediaId: "camera", t: 1.6, width: 320 });
    await checked("screen_area", { mediaId: "camera", set: [{ at: 1.6, area: [0, 0, 100, 100] }] });
    expect((await checked("timeline_frame", { ...look, version })).content.some(block => block.type === "image")).toBe(true);
    const moved = proposeChange(ctx, localUser(ctx), id, { autoApprove: true, description: "Move the card to the left",
      ops: [{ op: "updateClip", clipId: "overlay", patch: { transform: position(-.25) } }] }).change;
    expect(moved.state).toBe("approved");
    // Reading the current timeline elsewhere tells us nothing about the picture we inspected.
    await checked("timeline_at", { time: 3.5 });
    const stale = await call("timeline_framing", framing(25));
    expect(stale.isError, text(stale)).toBe(true);
    expect(text(stale)).toContain("timeline_frame");
    expect(text(stale)).toContain("1.6");
    // Retrying against the latest version without looking at the new layout is still unsafe.
    const retry = await call("timeline_framing", { ...framing(25), fromVersion: moved.toVersion });
    expect(retry.isError).toBe(true);
    expect(text(retry)).toContain("stale_framing");
    expect(ctx.repos.projects.header(id)!.head).toBe(moved.toVersion);

    await checked("timeline_frame", look);
    // A level adjustment on the very same shot leaves that picture valid.
    const quieter = proposeChange(ctx, localUser(ctx), id, { autoApprove: true, description: "Lower the recording level",
      ops: [{ op: "updateClip", clipId: "shot", patch: { volume: .8 } }] }).change;
    expect(quieter.state).toBe("approved");
    const saved = JSON.parse(text(await checked("timeline_framing", framing(0))));
    expect(saved.state).toBe("approved");
    expect(ctx.repos.projects.header(id)!.head).toBe(saved.toVersion);
    const { timeline: framed } = await client.timeline(id, saved.toVersion);
    expect(framed.tracks[0]!.clips.find(c => c.timelineIn === 1)).toMatchObject({ volume: .8, transform: { cropLeft: 0, cropRight: .25 } });
    expect(framed.tracks.find(t => t.id === "cards")!.clips[0]).toMatchObject({ id: "overlay", transform: { x: -.25 } });
  } finally {
    memory.mockRestore();
    await editor.close();
  }
}, 20000);

it("selects a four-frame menu that opens and disappears between normal screen thumbnails", async () => {
  const file = join(workspace.ctx.paths.media(projectId), "menu.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "color=white:s=640x360:r=30:d=2", "-vf", "drawbox=x=300:y=125:w=50:h=30:color=black:t=fill:enable='between(n,11,14)'",
    "-c:v","libx264",file]);
  workspace.ctx.repos.projects.putMedia(projectId, { id:"menu",name:"screen",path:"menu.mp4",kind:"video",fps:30,duration:2 }, "ready");
  const sheet = await ready(() => client.contactSheet(projectId,{mediaId:"menu",from:0,to:2,mode:"activity",count:6}));
  expect(sheet.windows[0]?.changedFrames).toBeGreaterThanOrEqual(2);
  expect(sheet.windows[0]?.timestamps.some(t=>t>=11/30-0.00001 && t<0.5)).toBe(true);
  await expect(client.contactSheet(projectId,{mediaId:"menu",from:0,to:13,mode:"activity"})).rejects.toMatchObject({status:400});
});

it("frames a recording on an area so the renderer fills the video with it, and shows the framed video before saving", async () => {
  const { ctx } = workspace;
  const editor = new Client({ name: "test", version: "1" });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId, agent: "claude", author: { type: "agent", name: "Claude" },
    fetch: fetchFromWorkspace });
  await server.connect(engineSide);
  await editor.connect(editorSide);
  const file = join(ctx.paths.media(projectId), "sample.mp4");
  /** A JPEG as 32x18 grey levels, coarse enough that resampling differences don't count. */
  const coarse = async (jpeg: Buffer) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
    "-vf", "scale=32:18:flags=area,format=gray", "-f", "rawvideo", "pipe:1"], { stdin: jpeg })).stdout;
  const apart = (a: Buffer, b: Buffer) => a.reduce((sum, level, i) => sum + Math.abs(level - b[i]!), 0) / a.length;
  try {
    const head = ctx.repos.projects.get(projectId)!.head;
    // The bottom-right quarter of the picture, then a pull back to all of it.
    const framings = [{ at: 0, show: [50, 50, 100, 100] }, { at: 1, show: [0, 0, 100, 100], over: 1 }];
    const preview = await editor.callTool({ name: "timeline_framing", arguments: { mediaId: "m", framings, preview: true, fromVersion: base } }) as CallToolResult;
    expect(preview.isError, JSON.stringify(preview.content.find(block => block.type === "text"))).toBeFalsy();
    const report = JSON.parse((preview.content.find(block => block.type === "text" && block.text.includes('"framings"')) as { text: string }).text);
    expect(report).toMatchObject({ preview: true, saved: false, clips: 1, video: "320x180" });
    expect(report.framings.map((f: { frame: number[]; zoom: number; arrives: string }) => [f.frame, f.zoom, f.arrives])).toEqual([[[50, 50, 100, 100], 2, "cut"], [[0, 0, 100, 100], 1, "move"]]);
    expect(ctx.repos.projects.get(projectId)!.head).toBe(head);
    const pictures = preview.content.filter(block => block.type === "image").map(block => Buffer.from((block as { data: string }).data, "base64"));
    expect(pictures).toHaveLength(2);
    // What the renderer drew is that quarter of the source, filling the video, and then the whole picture.
    const quarter = await coarse(await extractFrame(file, 0.08, { width: 320, area: [0.5, 0.5, 1, 1] }));
    const whole = await coarse(await extractFrame(file, 2.08, { width: 320 }));
    const source = await editor.callTool({ name: "media_frame", arguments: { mediaId: "m", t: 0.08, width: 320 } }) as CallToolResult;
    const frame = source.content.find(block => block.type === "image");
    expect(frame, source.content.find(block => block.type === "text")?.text).toBeDefined();
    expect(apart(await coarse(pictures[0]!), quarter)).toBeLessThan(6);
    expect(apart(await coarse(pictures[0]!), await coarse(Buffer.from(frame!.data, "base64")))).toBeGreaterThan(15);
    expect(apart(await coarse(pictures[1]!), whole)).toBeLessThan(6);

    // The entire test pattern may be shown. Give that area from the source frame before saving the crop.
    const area = await editor.callTool({ name: "screen_area", arguments: {
      mediaId: "m", set: [{ at: 0.08, area: [0, 0, 100, 100] }],
    } }) as CallToolResult;
    const evidence = area.content.find(block => block.type === "text")?.text ?? "";
    expect(area.isError, evidence).toBeFalsy();
    expect(JSON.parse(evidence).given).toMatchObject([{ area: [0, 0, 100, 100], seen: { at: 0.08, width: 320 } }]);
    const saved = await editor.callTool({ name: "timeline_framing", arguments: { mediaId: "m", framings, fromVersion: base, intent: "requested",
      description: "Framed the corner, then pulled back", reason: "The corner is what the narration is about." } }) as CallToolResult;
    expect(saved.isError, JSON.stringify(saved.content.find(block => block.type === "text"))).toBeFalsy();
    const change = JSON.parse((saved.content[0] as { text: string }).text);
    const made = ctx.repos.versions.get(projectId, change.toVersion)!.timeline;
    const clip = made.tracks[0]!.clips[0]!;
    expect(clip.kind === "media" && clip.keyframes?.map(k => [k.time, k.transform.scale, k.ease])).toEqual([[1, 2.006, "easeInOut"], [2, 1.003, "linear"]]);
    expect(change.backgroundShows).toBeUndefined();
  } finally { await editor.close(); }
});

// A shell script stands in for an FFmpeg built without libfreetype: real FFmpeg on PATH, refusing drawtext.
it.skipIf(process.platform === "win32")("says plainly, with no path, which pictures need text an FFmpeg without drawtext can't draw", async () => {
  const bin = join(directory, "ffmpeg-no-text");
  await writeFile(bin, [
    "#!/bin/sh",
    "for a; do",
    "  if [ \"$a\" = -filters ]; then ffmpeg \"$@\" | grep -v ' drawtext '; exit 0; fi",
    "  case \"$a\" in *drawtext*) refuse=1;; *.txt) [ -f \"$a\" ] && grep -q drawtext \"$a\" && refuse=1;; esac",
    "done",
    "if [ -n \"$refuse\" ]; then echo \"[AVFilterGraph @ 0x1] No such filter: 'drawtext'\" >&2; echo 'Error : Filter not found' >&2; exit 8; fi",
    "exec ffmpeg \"$@\"",
  ].join("\n") + "\n", { mode: 0o755 });
  const { ctx } = workspace;
  const captioned = proposeChange(ctx, localUser(ctx), projectId, { fromVersion: base, description: "Caption",
    ops: [{ op: "addTrack", track: { id: "words", kind: "caption", name: "Captions", clips: [
      { id: "line", kind: "caption", text: "Hello", timelineIn: 0, timelineOut: 4 }] } }] }).change.toVersion;
  vi.stubEnv("SCARLET_FFMPEG", bin);
  vi.stubEnv("SCARLET_CAPTION_RENDERER", "drawtext");
  try {
    const refusal = { code: "ffmpeg_missing_filter", message: expect.stringMatching(/^This copy of FFmpeg can’t draw text, so Scarlet can’t /) };
    const sound = await client.soundPicture(projectId, { mediaId: "m", from: 0.5, to: 2 }).catch(error => error);
    expect(sound).toMatchObject({ status: 422, ...refusal });
    expect(sound.message).not.toContain(directory);
    const grid = await workspace.app.request(client.fileUrl(`/projects/${projectId}/media/m/frame`) + "&t=1&w=320&grid=1");
    expect(grid.status).toBe(422);
    expect((await grid.json()).error).toMatchObject({ ...refusal, message: expect.stringContaining("label the grid’s lines") });
    // A picture of the video where a caption shows.
    const frame = await workspace.app.request(client.fileUrl(`/projects/${projectId}/versions/${captioned}/frame`) + "&frame=12");
    expect(frame.status).toBe(422);
    const { error } = await frame.json();
    expect(error).toMatchObject({ ...refusal, message: expect.stringContaining("draw the video’s captions") });
    expect(error.message).not.toContain(directory);
    // A contact sheet still comes, with each picture's time in its timestamps and a word on its missing labels.
    const { windows: [sheet] } = await ready(() => client.contactSheet(projectId, { mediaId: "m", from: 0.3, to: 3.3, count: 5, mode: "uniform" }));
    expect(sheet).toMatchObject({ note: UNLABELLED_SHEET });
    expect(sheet!.timestamps).toHaveLength(5);
  } finally { vi.unstubAllEnvs(); }
});

it("reads the text on finished frames, and after a save only on the frames it changed", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Read aloud", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=25:d=2",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(ctx.paths.media(id), "read.mp4")]);
  ctx.repos.projects.putMedia(id, { id: "read", kind: "video", name: "read", path: "read.mp4", hasAudio: false, duration: 2, fps: 25, width: 640, height: 360 }, "ready");
  const version = (second: Record<string, number> = {}) => {
    const tl = emptyTimeline(id);
    tl.tracks[0]!.clips = [makeMediaClip("read", 0, 1, 0, { id: "a" }), makeMediaClip("read", 1, 2, 1, { id: "b", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...second } })];
    return storeVersion(ctx, id, tl, { parent: null }).version;
  };
  // The reading models aren't in the tests: each frame reads as one line of its own.
  const read = vi.spyOn(stillText, "framesText").mockImplementation(async (_, frames) => frames.map(frame => [{ text: `${frame.length > 0}`, box: [0, 0, 1, 1] }]));
  try {
    const first = version();
    expect((await client.timelineText(id, { version: first, times: [0.5, 1.5, 0.5] })).pictures).toEqual([0.5, 1.5, 0.5].map(time => ({ time, lines: [{ text: "true", box: [0, 0, 1, 1] }] })));
    expect(read.mock.calls.map(([, frames]) => frames.length)).toEqual([2]);
    await client.timelineText(id, { version: version({ scale: 1.5 }), times: [0.5, 1.5] });
    expect(read.mock.calls.map(([, frames]) => frames.length)).toEqual([2, 1]);
    // Captions over the same pictures spell out what is said, so they are left off what is read.
    const captioned = storeVersion(ctx, id, applyOps(ctx.repos.versions.get(id, first)!.timeline, [{ op: "addTrack", track: { id: "words", kind: "caption", name: "Captions", clips: [
      { id: "line", kind: "caption", text: "Read aloud", timelineIn: 0, timelineOut: 2 }] } }] as never), { parent: null }).version;
    expect(captioned).not.toBe(first);
    await client.timelineText(id, { version: captioned, times: [0.5, 1.5] });
    expect(read.mock.calls.map(([, frames]) => frames.length)).toEqual([2, 1]);
    expect(await client.timelineText(id, { version: "gone", times: [0.5] }).catch(error => error)).toMatchObject({ status: 404 });
  } finally { read.mockRestore(); }
}, 20000);

it("reads the strip a crop a hair off the video's shape leaves along the edge of the drawn frame, and none once scaled to cover", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Edges", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=25:d=2",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(ctx.paths.media(id), "page.mp4")]);
  ctx.repos.projects.putMedia(id, { id: "page", kind: "video", name: "page", path: "page.mp4", hasAudio: false, duration: 2, fps: 25, width: 640, height: 360 }, "ready");
  const version = (transform: Record<string, number>) => {
    const tl = emptyTimeline(id);
    tl.tracks[0]!.clips = [makeMediaClip("page", 0, 2, 0, { id: "p", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...transform } })];
    return storeVersion(ctx, id, tl, { parent: null }).version;
  };
  // 1% off the top: under 1 px each side by the boxes, and the render puts it along one edge.
  const { frames } = await client.timelineEdges(id, { version: version({ cropTop: 0.01 }), times: [0.5, 1.5] });
  expect(frames.map(f => f.time)).toEqual([0.5, 1.5]);
  for (const { sides } of frames) {
    expect(Object.keys(sides).length).toBeGreaterThan(0);
    expect(Math.max(...Object.values(sides))).toBeLessThanOrEqual(3);
  }
  expect((await client.timelineEdges(id, { version: version({ cropTop: 0.01, scale: 1.02 }), times: [0.5] })).frames).toEqual([{ time: 0.5, sides: {} }]);
});

it("draws a named mix in its own shape while the open one has another", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Two shapes", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=25:d=2",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(ctx.paths.media(id), "poster.mp4")]);
  ctx.repos.projects.putMedia(id, { id: "poster", kind: "video", name: "poster", path: "poster.mp4", hasAudio: false, duration: 2, fps: 25, width: 640, height: 360 }, "ready");
  const tl = emptyTimeline(id);
  // The upright middle of the picture, a hair less high than the upright frame.
  tl.tracks[0]!.clips = [makeMediaClip("poster", 0, 2, 0, { id: "p", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0.342, cropRight: 0.342, cropTop: 0.01, cropBottom: 0 } })];
  const { version } = storeVersion(ctx, id, tl, { parent: null });
  ctx.repos.projects.initializeHead(id, null, version);
  await client.createBranch(id, { name: "Teaser", from: version, settings: { aspect: "9:16", width: 180, height: 320 } });
  expect(ctx.repos.projects.get(id)!.branch).toBe("main");

  const shape = async (branch?: string) => {
    const { pictures: [picture] } = await client.timelinePictures(id, { version, branch, times: [0.5], width: 320 });
    const file = join(directory, `${branch ?? "open"}.jpg`);
    await writeFile(file, Buffer.from(picture!.jpeg, "base64"));
    const { width, height } = await probeMedia(file);
    return [width, height];
  };
  expect(await shape()).toEqual([320, 180]);
  expect(await shape("Teaser")).toEqual([180, 320]);
  // Wide bars beside the picture on the open mix's frame, and a line along the edge of the upright one.
  expect((await client.timelineEdges(id, { version, times: [0.5] })).frames).toEqual([{ time: 0.5, sides: {} }]);
  const { frames: [upright] } = await client.timelineEdges(id, { version, branch: "Teaser", times: [0.5] });
  expect(Object.keys(upright!.sides).length).toBeGreaterThan(0);
  expect(Math.max(...Object.values(upright!.sides))).toBeLessThanOrEqual(4);
});

it("says where the video ends with a picture asked for past it, which is its last frame", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Short", { width: 320, height: 180, fps: 25 }));
  ctx.paths.ensureProject(id);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=1",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(ctx.paths.media(id), "short.mp4")]);
  ctx.repos.projects.putMedia(id, { id: "short", kind: "video", name: "short", path: "short.mp4", hasAudio: false, duration: 1, fps: 25, width: 320, height: 180 }, "ready");
  const tl = emptyTimeline(id);
  tl.tracks[0]!.clips = [makeMediaClip("short", 0, 1, 0, { id: "p" })];
  const { version } = storeVersion(ctx, id, tl, { parent: null });
  const { pictures } = await client.timelinePictures(id, { version, times: [0.5, 0.99, 1, 9], width: 320 });
  expect(pictures.map(({ jpeg: _, ...picture }) => picture)).toEqual([{ time: 0.5 }, { time: 0.99 }, { time: 1, ends: 1 }, { time: 9, ends: 1 }]);
  expect(new Set(pictures.slice(1).map(p => p.jpeg)).size).toBe(1);
});

it("doesn't take the gap beside a card for a strip along the picture behind it", async () => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Cards", { width: 640, height: 360, fps: 25 }));
  ctx.paths.ensureProject(id);
  const make = async (name: string, ...args: string[]) => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", ...args, join(ctx.paths.media(id), name)]);
    return name;
  };
  const still = ["-frames:v", "1"], size = { width: 640, height: 360 };
  const put = (id_: string, path: string, more: object) => ctx.repos.projects.putMedia(id, { id: id_, name: id_, path, ...size, ...more } as MediaAsset, "ready");
  put("side-room", await make("room.mp4", "color=c=0x181818:s=640x360:r=25:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p"), { kind: "video", hasAudio: false, duration: 2, fps: 25 });
  // A white card 14 px in from the left, with nothing around it, and the same card as a photo of its own.
  put("side-card", await make("card.png", "color=c=black@0:s=640x360,format=rgba,drawbox=x=14:y=40:w=240:h=280:color=white@1:t=fill:replace=1", ...still), { kind: "graphic", hasAlpha: true, duration: 2, graphic: { source: "card.html", opaqueShare: 0.29 } });
  put("side-photo", await make("photo.png", "color=c=white:s=240x280", ...still), { kind: "image", hasAlpha: false, width: 240, height: 280 });
  const version = (over: string, transform: Record<string, number> = {}, room: Record<string, number> = {}) => {
    const place = (t: Record<string, number>) => ({ x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...t });
    const tl = applyOps(emptyTimeline(id), [
      { op: "addTrack", track: { id: "cards", kind: "video", name: "Cards", clips: [] } },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("side-room", 0, 2, 0, { id: "r", transform: place(room) }) },
      { op: "addClip", trackId: "cards", clip: makeMediaClip(over, 0, 2, 0, { id: "c", transform: place(transform) }) },
    ] as never);
    return storeVersion(ctx, id, tl, { parent: null }).version;
  };
  const sides = async (v: string) => (await client.timelineEdges(id, { version: v, times: [0.5] })).frames[0]!.sides;
  expect(await sides(version("side-card"))).toEqual({});
  // Its box runs from 14 px in to 254.
  expect(await sides(version("side-photo", { x: -0.291, scale: 0.778 }))).toEqual({});
  // Moved 12 px to the edge, it leaves two of the room beside it: a line, whoever's it is.
  expect(await sides(version("side-card", { x: -12 / 640 }))).toEqual({ left: 2 });
});
