import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, type EditorMarksState, type ProjectSummary } from "@scarlet/shared";
import { createProject, emptyTimeline, formatTimecode, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";
import { describePictureMarks, pictureMarkLine } from "./prompt.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

const SAMPLE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("annotated")]);

async function connect(sc: ScarletClient, ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(sc, {
    projectId: "prj_test",
    agent: "claude",
    author: { type: "agent", id: "claude", name: "claude", model: "opus" },
    ...ctx,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "marks-test", version: "0" });
  await client.connect(b);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("pictureMarkLine & describePictureMarks", () => {
  it("formats point, box, and draw marks consistently", () => {
    expect(pictureMarkLine({ kind: "point", box: { x: 0.25, y: 0.5, w: 0, h: 0 } }, 1, false)).toBe(
      "a point at 0.25 across, 0.50 down",
    );
    expect(pictureMarkLine({ kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }, 2, true)).toBe(
      "mark 2, a box over 0.10–0.40 across and 0.20–0.60 down",
    );
    expect(pictureMarkLine({ kind: "draw", box: { x: 0.15, y: 0.25, w: 0.5, h: 0.2 } }, 1, true)).toBe(
      "mark 1, a line drawn by hand over 0.15–0.65 across and 0.25–0.45 down",
    );
    expect(
      describePictureMarks(
        {
          time: 4.5,
          version: "v2",
          marks: [
            { kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
            { kind: "point", box: { x: 0.75, y: 0.8, w: 0, h: 0 } },
          ],
        },
        30,
      ),
    ).toBe(
      `The editor drew 2 numbered marks on the picture at timeline 4.50 s (${formatTimecode(4.5, 30)}) on version v2, in fractions of the frame from its top left: mark 1, a box over 0.10–0.40 across and 0.20–0.60 down; mark 2, a point at 0.75 across, 0.80 down.`,
    );
  });
});

describe("project_get editor marks", () => {
  let mock: MockServer;

  beforeAll(async () => {
    mock = await startMockServer(makeState());
  });

  afterAll(async () => {
    await mock.close();
  });

  beforeEach(() => {
    mock.requests.length = 0;
    mock.state.marks = { markedFrame: null, position: null, selectedRange: null };
    mock.state.markedFrameImage = undefined;
    mock.state.extra = undefined;
    mock.state.project.media = [
      { id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 120, fps: 30, width: 1920, height: 1080, hasAudio: true, transcriptId: "t1" },
      { id: "m60", kind: "video", name: "broll60.mp4", path: "broll60.mp4", duration: 60, fps: 60, width: 1920, height: 1080, hasAudio: false },
    ];
  });

  it("omits markedFrame, editorPosition, and selectedRange when null and returns only text", async () => {
    const sc = new ScarletClient({ baseUrl: mock.url, token: "tok" });
    const conn = await connect(sc);
    try {
      const res = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      expect(res.content).toHaveLength(1);
      expect(res.content[0]!.type).toBe("text");
      const json = JSON.parse((res.content[0] as { text: string }).text);
      expect(json).not.toHaveProperty("markedFrame");
      expect(json).not.toHaveProperty("editorPosition");
      expect(json).not.toHaveProperty("selectedRange");
      expect(mock.requests.some(r => r.method === "GET" && r.path === "/projects/prj_test/marks")).toBe(true);
      expect(mock.requests.some(r => r.method === "GET" && r.path === "/projects/prj_test/marks/image")).toBe(false);
    } finally {
      await conn.close();
    }
  });

  it("includes markedFrame (with summary and annotated image), editorPosition, and selectedRange when caps.images is true", async () => {
    mock.state.marks = {
      markedFrame: {
        time: 12.5,
        version: "v3",
        marks: [
          { kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
          { kind: "point", box: { x: 0.75, y: 0.8, w: 0, h: 0 } },
        ],
      },
      position: { time: 4.5, mediaId: "m60" },
      selectedRange: { start: 2.0, end: 10.5, version: "v3" },
    };
    mock.state.markedFrameImage = { mimeType: "image/png", data: SAMPLE_PNG };

    const sc = new ScarletClient({ baseUrl: mock.url, token: "tok" });
    const conn = await connect(sc, { capabilities: { images: true } });
    try {
      const res = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      expect(res.content).toHaveLength(2);
      expect(res.content[0]!.type).toBe("text");
      const body = JSON.parse((res.content[0] as { text: string }).text);
      expect(body.markedFrame).toEqual({
        time: 12.5,
        timecode: formatTimecode(12.5, 30),
        version: "v3",
        marks: mock.state.marks.markedFrame!.marks,
        summary: describePictureMarks(mock.state.marks.markedFrame!, 30),
      });
      expect(body.editorPosition).toEqual({
        time: 4.5,
        timecode: formatTimecode(4.5, 60),
        mediaId: "m60",
      });
      expect(body.selectedRange).toEqual({
        start: 2.0,
        end: 10.5,
        startTimecode: formatTimecode(2.0, 30),
        endTimecode: formatTimecode(10.5, 30),
        version: "v3",
      });
      expect(res.content[1]).toEqual({
        type: "image",
        mimeType: "image/png",
        data: SAMPLE_PNG.toString("base64"),
      });
    } finally {
      await conn.close();
    }
  });

  it("omits image block and never fetches /marks/image when caps.images is false, while still offering project_get", async () => {
    mock.state.marks = {
      markedFrame: {
        time: 3.0,
        mediaId: "m1",
        marks: [{ kind: "point", box: { x: 0.5, y: 0.5, w: 0, h: 0 } }],
      },
      position: { time: 3.0, version: "v1" },
      selectedRange: null,
    };
    mock.state.markedFrameImage = { mimeType: "image/png", data: SAMPLE_PNG };

    const sc = new ScarletClient({ baseUrl: mock.url, token: "tok" });
    const conn = await connect(sc, { agent: "ollama", capabilities: { images: false } });
    try {
      const { tools } = await conn.client.listTools();
      expect(tools.map(t => t.name)).toContain("project_get");

      const res = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      expect(res.content).toHaveLength(1);
      expect(res.content[0]!.type).toBe("text");
      const body = JSON.parse((res.content[0] as { text: string }).text);
      expect(body.markedFrame).toMatchObject({
        time: 3.0,
        timecode: formatTimecode(3.0, 30),
        mediaId: "m1",
      });
      expect(body.markedFrame.summary).toContain("a point at 0.50 across, 0.50 down");
      expect(body.editorPosition).toEqual({
        time: 3.0,
        timecode: formatTimecode(3.0, 30),
        version: "v1",
      });
      expect(body).not.toHaveProperty("selectedRange");
      expect(mock.requests.some(r => r.path.endsWith("/marks/image"))).toBe(false);
    } finally {
      await conn.close();
    }
  });

  it("falls back gracefully when /marks fails or /marks/image returns 204/404/500", async () => {
    const sc = new ScarletClient({ baseUrl: mock.url, token: "tok" });
    const conn = await connect(sc, { capabilities: { images: true } });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. /marks returns 500 -> project_get still succeeds without mark fields.
      mock.state.extra = (req, res) => {
        if (req.path === "/projects/prj_test/marks") {
          res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "boom", message: "fail" } }));
          return true;
        }
        return false;
      };
      const noMarksRes = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(noMarksRes.isError).toBeFalsy();
      expect(noMarksRes.content).toHaveLength(1);
      const noMarksBody = JSON.parse((noMarksRes.content[0] as { text: string }).text);
      expect(noMarksBody.id).toBe("prj_test");
      expect(noMarksBody).not.toHaveProperty("markedFrame");

      // 2. /marks succeeds with markedFrame, but /marks/image returns null (204) -> JSON includes markedFrame, no image block.
      mock.state.extra = undefined;
      mock.state.marks = {
        markedFrame: { time: 5, marks: [{ kind: "box", box: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } }] },
        position: null,
        selectedRange: null,
      };
      mock.state.markedFrameImage = null;
      const noImgRes = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(noImgRes.isError).toBeFalsy();
      expect(noImgRes.content).toHaveLength(1);
      const noImgBody = JSON.parse((noImgRes.content[0] as { text: string }).text);
      expect(noImgBody.markedFrame).toBeDefined();

      // 3. /marks/image returns 500 -> caught gracefully, JSON still returned without image block.
      mock.state.extra = (req, res) => {
        if (req.path === "/projects/prj_test/marks/image") {
          res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "render_failed", message: "failed" } }));
          return true;
        }
        return false;
      };
      const imgErrRes = (await conn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(imgErrRes.isError).toBeFalsy();
      expect(imgErrRes.content).toHaveLength(1);
      expect(JSON.parse((imgErrRes.content[0] as { text: string }).text).markedFrame).toBeDefined();
    } finally {
      mock.state.extra = undefined;
      stderr.mockRestore();
      await conn.close();
    }
  });
});

describe("project_get marks with allowProjectSwitch / followLatest", () => {
  function makeStored(id: string, name: string, updatedAt: string, marks: EditorMarksState, png?: Buffer) {
    const project = createProject(name, { fps: 30 });
    project.id = id;
    project.createdAt = updatedAt;
    project.updatedAt = updatedAt;
    project.head = `v_${id}`;
    project.media = [{ id: `m_${id}`, kind: "video", name: `${name}.mp4`, path: `${name}.mp4`, duration: 10, fps: 30, width: 1920, height: 1080, hasAudio: true }];
    const timeline = emptyTimeline(id);
    timeline.version = `v_${id}`;
    timeline.tracks[0]!.clips = [makeMediaClip(`m_${id}`, 0, 10, 0)];
    return { project, timeline, marks, png };
  }

  it("preserves image block in content[1] while merging switchedFrom, newerProject, and switched into content[0]", async () => {
    const p1 = makeStored(
      "prj_1",
      "First",
      "2026-11-28T10:00:00.000Z",
      {
        markedFrame: { time: 1.5, marks: [{ kind: "point", box: { x: 0.3, y: 0.4, w: 0, h: 0 } }] },
        position: { time: 1.5, version: "v_prj_1" },
        selectedRange: null,
      },
      SAMPLE_PNG,
    );
    const p2Marks: EditorMarksState = {
      markedFrame: { time: 2.5, marks: [{ kind: "box", box: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }] },
      position: null,
      selectedRange: { start: 1, end: 3, version: "v_prj_2" },
    };
    const p2Png = Buffer.concat([SAMPLE_PNG, Buffer.from("-v2")]);
    const projects = new Map<string, { project: Project; timeline: Timeline; marks: EditorMarksState; png?: Buffer }>([
      ["prj_1", p1],
    ]);

    const fetchImpl: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname.replace(/^\/api/, "");
      if (path === "/projects") {
        const list: ProjectSummary[] = [...projects.values()].map(({ project }) => ({
          id: project.id,
          name: project.name,
          settings: project.settings,
          head: project.head,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          mediaCount: project.media.length,
          pendingChanges: 0,
          openNotes: 0,
          duration: 10,
        }));
        return Response.json({ projects: list });
      }
      const m = /^\/projects\/([^/]+)(\/marks(?:\/image)?)?$/.exec(path);
      if (m) {
        const entry = projects.get(m[1]!);
        if (!entry) return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 });
        if (!m[2]) return Response.json({ project: entry.project, timeline: entry.timeline });
        if (m[2] === "/marks") return Response.json(entry.marks);
        if (m[2] === "/marks/image") {
          return entry.png
            ? new Response(new Uint8Array(entry.png), { status: 200, headers: { "content-type": "image/png" } })
            : new Response(null, { status: 204 });
        }
      }
      return Response.json({ error: { code: "not_found", message: `no route for ${path}` } }, { status: 404 });
    };

    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetchImpl });

    // 1. followLatest -> switchedFrom preserves image block in content[1]
    const followConn = await connect(api, { projectId: undefined, allowProjectSwitch: true, followLatest: true, capabilities: { images: true } });
    try {
      const first = (await followConn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(first.content).toHaveLength(2);
      expect(first.content[1]).toEqual({ type: "image", mimeType: "image/png", data: SAMPLE_PNG.toString("base64") });

      projects.set("prj_2", makeStored("prj_2", "Second", "2026-11-29T10:00:00.000Z", p2Marks, p2Png));
      const second = (await followConn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(second.content).toHaveLength(2);
      const secondJson = JSON.parse((second.content[0] as { text: string }).text);
      expect(secondJson.switchedFrom).toMatchObject({ id: "prj_1" });
      expect(secondJson.markedFrame.time).toBe(2.5);
      expect(secondJson.selectedRange).toMatchObject({ start: 1, end: 3 });
      expect(second.content[1]).toEqual({ type: "image", mimeType: "image/png", data: p2Png.toString("base64") });
    } finally {
      await followConn.close();
    }

    // 2. Pinned -> newerProject and project_select switched preserve image block in content[1]
    const pinnedConn = await connect(api, { projectId: "prj_1", allowProjectSwitch: true, followLatest: false, capabilities: { images: true } });
    try {
      const pinned = (await pinnedConn.client.callTool({ name: "project_get", arguments: {} })) as CallToolResult;
      expect(pinned.content).toHaveLength(2);
      const pinnedJson = JSON.parse((pinned.content[0] as { text: string }).text);
      expect(pinnedJson.newerProject).toMatchObject({ id: "prj_2", name: "Second" });
      expect(pinnedJson.markedFrame.time).toBe(1.5);
      expect(pinned.content[1]).toEqual({ type: "image", mimeType: "image/png", data: SAMPLE_PNG.toString("base64") });

      const selected = (await pinnedConn.client.callTool({ name: "project_select", arguments: { projectId: "prj_2" } })) as CallToolResult;
      expect(selected.content).toHaveLength(2);
      const selectedJson = JSON.parse((selected.content[0] as { text: string }).text);
      expect(selectedJson.switched).toBe(true);
      expect(selectedJson.previousProjectId).toBe("prj_1");
      expect(selectedJson.markedFrame.time).toBe(2.5);
      expect(selected.content[1]).toEqual({ type: "image", mimeType: "image/png", data: p2Png.toString("base64") });
    } finally {
      await pinnedConn.close();
    }
  });
});
