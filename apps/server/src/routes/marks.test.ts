import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ScarletClient, type WsEvent } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { clearEditorMarks } from "../services/editorMarks.js";
import { storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
let client: ScarletClient;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-marks-routes-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Marks"));
  client = new ScarletClient({
    baseUrl: "https://engine.invalid",
    token: accessToken(workspace.ctx),
    fetch: (url, init) => workspace.app.request(String(url), init),
  });
});

afterEach(async () => {
  clearEditorMarks(project.id);
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken(workspace.ctx)}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

it("returns empty marks initially and 404 for unknown projects", async () => {
  expect((await api("GET", "/projects/missing/marks")).status).toBe(404);
  expect((await api("POST", "/projects/missing/marks", {})).status).toBe(404);
  expect((await api("GET", "/projects/missing/marks/image")).status).toBe(404);

  const initial = await client.editorMarks(project.id);
  expect(initial).toEqual({ markedFrame: null, position: null, selectedRange: null });

  const emptyImageRes = await api("GET", `/projects/${project.id}/marks/image`);
  expect(emptyImageRes.status).toBe(204);
  expect(await client.editorMarkedFrameImage(project.id)).toBeNull();
});

it("merges partial updates, clears null fields, emits marks.updated on bus, and validates payloads", async () => {
  const events: WsEvent[] = [];
  const onWs = (event: WsEvent) => events.push(event);
  workspace.ctx.bus.on("ws", onWs);
  try {
    const pos = { time: 1.5, version: "v1" };
    const afterPos = await client.setEditorMarks(project.id, { position: pos });
    expect(afterPos.position).toEqual(pos);
    expect(afterPos.markedFrame).toBeNull();
    expect(afterPos.selectedRange).toBeNull();
    expect(typeof afterPos.updatedAt).toBe("string");

    const range = { start: 2, end: 5, version: "v1" };
    const frame = {
      time: 3,
      version: "v1",
      marks: [{ kind: "box" as const, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }],
    };
    const afterFrameAndRange = await client.setEditorMarks(project.id, { markedFrame: frame, selectedRange: range });
    expect(afterFrameAndRange.position).toEqual(pos);
    expect(afterFrameAndRange.markedFrame).toEqual(frame);
    expect(afterFrameAndRange.selectedRange).toEqual(range);

    // Clearing markedFrame preserves position and selectedRange
    const afterClearFrame = await client.setEditorMarks(project.id, { markedFrame: null });
    expect(afterClearFrame.markedFrame).toBeNull();
    expect(afterClearFrame.position).toEqual(pos);
    expect(afterClearFrame.selectedRange).toEqual(range);

    expect(events.filter(e => e.type === "marks.updated")).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: "marks.updated", projectId: project.id, marks: afterClearFrame });

    expect(await client.editorMarks(project.id)).toEqual(afterClearFrame);

    // Invalid body rejected with 400
    expect((await api("POST", `/projects/${project.id}/marks`, { markedFrame: { time: -1, marks: [] } })).status).toBe(400);
    expect((await api("POST", `/projects/${project.id}/marks`, { position: { time: -5 } })).status).toBe(400);
  } finally {
    workspace.ctx.bus.off("ws", onWs);
  }
});

it("renders annotated PNG image with clamped width and Cache-Control: no-store, returning 204 after clear or trash", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const mediaFile = join(ctx.paths.media(project.id), "sample.mp4");
  execFileSync(FFMPEG, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", mediaFile,
  ]);
  ctx.repos.projects.putMedia(project.id, {
    id: "sample", kind: "video", name: "Sample", path: "sample.mp4", duration: 2, fps: 25, width: 640, height: 360,
  }, "ready");
  const head = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "sample", [{ start: 0, end: 2 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: head.version });

  await client.setEditorMarks(project.id, {
    markedFrame: {
      time: 0.5,
      marks: [
        { kind: "box", box: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } },
        { kind: "point", box: { x: 0.7, y: 0.7, w: 0, h: 0 } },
      ],
    },
  });

  // Invalid width parameter rejected
  expect((await api("GET", `/projects/${project.id}/marks/image?width=abc`)).status).toBe(400);

  // Clamped width below 320 -> 320
  const narrowRes = await api("GET", `/projects/${project.id}/marks/image?width=100`);
  expect(narrowRes.status).toBe(200);
  expect(narrowRes.headers.get("Content-Type")).toBe("image/png");
  expect(narrowRes.headers.get("Cache-Control")).toBe("no-store");
  const narrowPng = Buffer.from(await narrowRes.arrayBuffer());
  expect(narrowPng.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(narrowPng.readUInt32BE(16)).toBe(320);

  // Client helper reads PNG bytes cleanly
  const fetched = await client.editorMarkedFrameImage(project.id, { width: 480 });
  expect(fetched?.mimeType).toBe("image/png");
  expect(Buffer.from(fetched!.data).readUInt32BE(16)).toBe(480);

  // Source mediaId frame
  await client.setEditorMarks(project.id, {
    markedFrame: {
      time: 1.0,
      mediaId: "sample",
      marks: [{ kind: "draw", box: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, points: [[0.1, 0.1], [0.4, 0.4]] }],
    },
  });
  const mediaImage = await client.editorMarkedFrameImage(project.id, { width: 9999 });
  expect(mediaImage?.mimeType).toBe("image/png");
  expect(Buffer.from(mediaImage!.data).readUInt32BE(16)).toBe(1920); // clamped to 1920

  // Clearing markedFrame returns 204
  await client.setEditorMarks(project.id, { markedFrame: null });
  expect((await api("GET", `/projects/${project.id}/marks/image`)).status).toBe(204);

  // Trashing project clears marks
  await client.setEditorMarks(project.id, { position: { time: 0.5 } });
  expect((await api("DELETE", `/projects/${project.id}`)).status).toBe(200);
  expect((await api("GET", `/projects/${project.id}/marks`)).status).toBe(404);
});
