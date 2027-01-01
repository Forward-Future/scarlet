import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LearnSession, ScarletClient, Task } from "@scarlet/shared";
import { buildSystemPrompt } from "./prompt.js";
import { createScarletMcpServer } from "./server.js";

function makeClient(routes: Record<string, (init?: RequestInit) => unknown>, binaryRoutes: Record<string, Uint8Array> = {}) {
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname.replace(/^\/api/, "");
    if (binaryRoutes[path]) {
      return new Response(new Uint8Array(binaryRoutes[path]!), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }
    const key = `${init?.method ?? "GET"} ${path}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: { code: "not_found", message: key } }), { status: 404, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify(handler(init)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { client: new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetcher }), fetcher };
}

describe("Learn mode MCP tools and prompt", () => {
  const now = "2026-12-03T12:00:00.000Z";
  const session = LearnSession.parse({
    id: "lrn_1",
    name: "studio-look",
    videos: [{
      id: "lv_1",
      name: "reference-a.mp4",
      source: "upload",
      duration: 185,
      width: 1920,
      height: 1080,
      hasAudio: true,
      status: "ready",
      measurements: {
        cutsPerMinute: 14.5, medianShotSeconds: 4.0, integratedLufs: -14.2, loudnessRangeLu: 5.5, truePeakDbfs: -1.1,
        pausesPerMinute: 1.6, medianPauseSeconds: 0.42, pausesOver1s: 1,
        speechGaps: { source: "local transcript", hasTranscript: true, through: 185, windows: [{ start: 8.12, end: 12.65 }] },
      },
      closingSheet: { frameId: "lf_motion", timestamps: [183, 183.5, 184, 184.5] },
      keyFrames: [{ id: "lf_1", time: 2.0, label: "Opening" }],
      createdAt: now,
    }],
    createdAt: now,
    updatedAt: now,
  });

  it("exposes Learn authoring tools exclusively on learn_from_video tasks and saves drafts cleanly", async () => {
    const savedBodies: unknown[] = [];
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const { client, fetcher } = makeClient({
      "GET /learn/lrn_1/videos/lv_1/transcript": () => ({ videoId: "lv_1", source: "local transcript", transcript: "[0–2] Opening line" }),
      "GET /learn/lrn_1": () => ({ learnSession: session, edits: [] }),
      "POST /projects/prj_1/tasks/tsk_learn/learn-draft": (init) => {
        savedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return { learnSession: { ...session, name: "studio-look" } };
      },
    }, {
      "/learn/lrn_1/videos/lv_1/frames/lf_1": fakeJpeg,
    });

    const task = Task.parse({
      id: "tsk_learn",
      projectId: "prj_1",
      kind: "learn_from_video",
      agent: "claude",
      instruction: "Study this video",
      context: { learnSessionId: "lrn_1", learnVideoIds: ["lv_1"] },
      state: "running",
      hostId: "hst_1",
      createdBy: { type: "human", id: "usr_1", name: "Editor" },
    });

    const server = createScarletMcpServer(client, {
      projectId: "prj_1",
      taskId: task.id,
      task,
      agent: "claude",
      author: { type: "agent", id: "claude", name: "Claude" },
      watcher: { agent: "gemini", label: "Gemini 3 Pro" },
      listener: { agent: "gemini", label: "Gemini 3 Pro" },
      fetch: fetcher,
    });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(cTr);

    try {
      const { tools } = await mcp.listTools();
      const names = tools.map(t => t.name);
      expect(names).toContain("learn_session_get");
      expect(names).toContain("learn_video_frame");
      expect(names).toContain("learn_watch");
      expect(names).toContain("learn_listen");
      expect(names).toContain("learn_save_draft");
      expect(names).toContain("learn_preview_render");
      expect(names).not.toContain("timeline_propose");

      const study = await mcp.callTool({ name: "learn_session_get", arguments: {} });
      const data = JSON.stringify(study.content);
      expect(data).toContain("speechGaps");
      expect(data).toContain("lf_motion");
      expect(data).not.toContain("pausesPerMinute");
      expect(data).not.toContain("medianPauseSeconds");
      expect(data).not.toContain("pausesOver1s");

      expect(data).not.toContain("Opening line");
      const words = await mcp.callTool({ name: "learn_session_get", arguments: { transcriptVideoId: "lv_1" } });
      expect(JSON.stringify(words.content)).toContain("[0–2] Opening line");
      const other = await mcp.callTool({ name: "learn_session_get", arguments: { transcriptVideoId: "lv_2" } });
      expect(other.isError).toBe(true);
      expect(JSON.stringify(other.content)).toContain("selected reference");
      const frameRes = await mcp.callTool({ name: "learn_video_frame", arguments: { videoId: "lv_1", frameId: "lf_1" } });
      expect((frameRes.content as Array<{ type: string }>).some(c => c.type === "image")).toBe(true);

      const saveRes = await mcp.callTool({
        name: "learn_save_draft",
        arguments: {
          name: "studio-look",
          review: { choices: [{ rule: "Use short pauses.", videoIds: ["lv_1"] }] },
          style: { colorLook: { references: [{ assetId: "lf_1", label: "Studio daylight" }], grade: { mix: 0.5 } } },
          skill: { description: "Tight studio cuts", instructions: "Cut dead air over 0.45s." },
        },
      });
      expect(saveRes.isError).toBeFalsy();
      expect(savedBodies).toEqual([expect.objectContaining({ learnSessionId: "lrn_1", hostId: "hst_1", name: "studio-look" })]);
      expect(savedBodies[0]).toMatchObject({
        review: { choices: [{ rule: "Use short pauses.", videoIds: ["lv_1"] }] },
        style: { colorLook: { references: [{ assetId: "lf_1", label: "Studio daylight" }], grade: { mix: 0.5 } } },
      });
      expect(JSON.stringify(saveRes.content)).not.toContain("nameKept");

      // A study that already has a name keeps it, and the result says so.
      const renameRes = await mcp.callTool({ name: "learn_save_draft", arguments: { name: "punchy-tech" } });
      expect(renameRes.isError).toBeFalsy();
      expect(JSON.stringify(renameRes.content)).toContain("already named");
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("builds a Learn prompt with deterministic measurements, key frames, and zero topic leakage guidance", () => {
    const prompt = buildSystemPrompt({
      project: "",
      skills: [],
      task: { kind: "learn_from_video", instruction: "Match this style", agent: "claude", context: { learnSessionId: "lrn_1" } },
      learnSession: {
        session: { ...session, videos: [...session.videos, { ...session.videos[0]!, id: "lv_2", originalFor: "lv_1" }] },
        watcher: { agent: "gemini", label: "Gemini 3 Pro" },
        listener: { agent: "gemini", label: "Gemini 3 Pro" },
      },
    });
    expect(prompt).toContain("Scarlet Learn mode");
    expect(prompt).toContain("original recording for lv_1");
    expect(prompt).toContain("fromOriginal");
    expect(prompt).toContain("14.5 cuts/min");
    expect(prompt).toContain("-14.2 LUFS");
    expect(prompt).toContain("lf_1");
    expect(prompt).toContain("8.12–12.65s");
    expect(prompt).toContain("Timed words available (local transcript");
    expect(prompt).toContain("lf_motion");
    expect(prompt).not.toContain("pauses/min");
    expect(prompt).toContain("Zero topic leakage");
    expect(prompt).toContain("learn_watch");
    expect(prompt).toContain("learn_listen");
  });
});
