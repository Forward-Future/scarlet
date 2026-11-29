import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveFfmpeg } from "@scarlet/render";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { storeVersion } from "./services/timeline.js";

const execFileAsync = promisify(execFile);

let directory: string;
let workspace: ScarletApp;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-branch-aspect-render-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function api(method: string, path: string, body?: unknown) {
  const res = await workspace.app.request("/api" + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${accessToken(workspace.ctx)}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function waitForRender(renderId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const res = await api("GET", `/renders/${renderId}`);
    const render = res.json.render;
    if (render.state === "done") return render;
    if (render.state === "failed" || render.state === "cancelled") {
      throw new Error(`Render ${renderId} ${render.state}: ${render.error ?? "unknown"}`);
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for render ${renderId}`);
}

it("renders 16:9 on main and 9:16 on a vertical branch within the same project with distinct render keys", async () => {
  const ffmpeg = resolveFfmpeg();
  const project = workspace.ctx.repos.projects.insert(
    createProject("Trailer", { aspect: "16:9", width: 320, height: 180, fps: 30 }),
    true,
  );
  workspace.ctx.paths.ensureProject(project.id);

  // Generate a real 1s 320x180 16:9 video clip with audio.
  const srcPath = join(workspace.ctx.paths.media(project.id), "clip.mp4");
  await execFileAsync(ffmpeg, [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=duration=1:size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    srcPath,
  ]);
  workspace.ctx.repos.projects.putMedia(
    project.id,
    { id: "clip_1", name: "clip.mp4", kind: "video", path: "clip.mp4", duration: 1, width: 320, height: 180, fps: 30, hasAudio: true },
    "ready",
  );
  const v1 = storeVersion(workspace.ctx, project.id, timelineFromKeepRanges(project.id, "clip_1", [{ start: 0, end: 1 }]), {
    parent: null,
    description: "Initial cut",
  });
  workspace.ctx.repos.projects.update(project.id, { head: v1.version });

  // 1) Export on main (16:9 -> 320x180).
  const mainRenderReq = await api("POST", `/projects/${project.id}/renders`, { version: v1.version, kind: "export", quality: "delivery" });
  expect(mainRenderReq.status).toBe(201);
  const mainRender = await waitForRender(mainRenderReq.json.render.id);
  const mainProbe = await workspace.ctx.render.probeMedia(join(workspace.ctx.paths.renders(project.id), mainRender.path));
  expect(mainProbe).toMatchObject({ width: 320, height: 180 });

  // 2) Create a 9:16 branch ("Shorts") from the exact same version v1 -> short side 180 preserved (180x320).
  const shortsRes = await api("POST", `/projects/${project.id}/branches`, {
    name: "Shorts",
    from: v1.version,
    expectedHead: v1.version,
    expectedBranch: "main",
    settings: { aspect: "9:16" },
  });
  expect(shortsRes.status).toBe(200);
  expect(shortsRes.json.project.settings).toMatchObject({ aspect: "9:16", width: 180, height: 320 });

  // 3) Export on Shorts (9:16 -> 180x320) and confirm cache key differs from main.
  const shortsRenderReq = await api("POST", `/projects/${project.id}/renders`, { version: v1.version, kind: "export", quality: "delivery" });
  expect(shortsRenderReq.status).toBe(201);
  const shortsRender = await waitForRender(shortsRenderReq.json.render.id);
  expect(shortsRender.key).not.toBe(mainRender.key);
  const shortsProbe = await workspace.ctx.render.probeMedia(join(workspace.ctx.paths.renders(project.id), shortsRender.path));
  expect(shortsProbe).toMatchObject({ width: 180, height: 320 });

  // 4) Switch back to main -> 16:9 (320x180) restored.
  const backMain = await api("POST", `/projects/${project.id}/branches`, {
    name: "main",
    expectedHead: v1.version,
    expectedBranch: "Shorts",
  });
  expect(backMain.status).toBe(200);
  expect(backMain.json.project.settings).toMatchObject({ aspect: "16:9", width: 320, height: 180 });
}, 60_000);
