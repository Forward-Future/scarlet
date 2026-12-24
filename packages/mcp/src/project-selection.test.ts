import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, Task, type ProjectSummary } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, type Project, type Timeline, type Transcript } from "@scarlet/timeline";
import { pickLatestProject, resolveProjectSelection, sortProjectsNewestFirst } from "./project-selection.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

function textOf(r: CallToolResult): string {
  return r.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map(c => c.text).join("\n");
}

interface StoredProject {
  project: Project;
  timeline: Timeline;
  transcripts: Record<string, Transcript>;
}

function makeProject(id: string, name: string, updatedAt: string, opts: { archived?: boolean; mediaId?: string; transcriptWord?: string } = {}): StoredProject {
  const project = createProject(name, { fps: 30 });
  project.id = id;
  project.createdAt = updatedAt;
  project.updatedAt = updatedAt;
  project.archived = opts.archived ?? false;
  project.head = `v_${id}`;
  const mediaId = opts.mediaId ?? `m_${id}`;
  project.media = [
    { id: mediaId, kind: "video", name: `${name}.mp4`, path: `${name}.mp4`, duration: 10, fps: 30, width: 1920, height: 1080, hasAudio: true, transcriptId: `tr_${id}` },
  ];
  const timeline = emptyTimeline(id);
  timeline.version = `v_${id}`;
  timeline.tracks[0]!.clips = [makeMediaClip(mediaId, 0, 10, 0)];
  const transcripts: Record<string, Transcript> = {
    [mediaId]: {
      id: `tr_${id}`,
      projectId: id,
      mediaId,
      segments: [{ id: "s1", text: opts.transcriptWord ?? name, start: 0.2, end: 0.8, words: [{ text: opts.transcriptWord ?? name, start: 0.2, end: 0.8 }] }],
    },
  };
  return { project, timeline, transcripts };
}

function createMultiProjectApi(initial: StoredProject[]) {
  const projects = new Map<string, StoredProject>(initial.map(entry => [entry.project.id, entry]));

  const summaryOf = ({ project }: StoredProject): ProjectSummary => ({
    id: project.id,
    name: project.name,
    settings: project.settings,
    head: project.head,
    archived: project.archived,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    mediaCount: project.media.length,
    pendingChanges: 0,
    openNotes: 0,
    duration: 10,
  });

  /** Every call that would change something, as "POST /projects/prj_1/renders". */
  const writes: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    if (method !== "GET") writes.push(`${method} ${path}`);
    const renderMatch = /^\/projects\/([^/]+)\/renders$/.exec(path);
    if (renderMatch && method === "POST") {
      return Response.json({ render: { id: `rnd_${renderMatch[1]}`, projectId: renderMatch[1], state: "queued" } });
    }
    if (path === "/projects") {
      return Response.json({ projects: [...projects.values()].map(summaryOf) });
    }
    const workspaceMatch = /^\/projects\/([^/]+)$/.exec(path);
    if (workspaceMatch) {
      const entry = projects.get(workspaceMatch[1]!);
      if (!entry) return Response.json({ error: { code: "not_found", message: "project not found" } }, { status: 404 });
      return Response.json({ project: entry.project, timeline: entry.timeline });
    }
    const timelineMatch = /^\/projects\/([^/]+)\/timeline$/.exec(path);
    if (timelineMatch) {
      const entry = projects.get(timelineMatch[1]!);
      if (!entry) return Response.json({ error: { code: "not_found", message: "project not found" } }, { status: 404 });
      return Response.json({ timeline: entry.timeline });
    }
    const transcriptMatch = /^\/projects\/([^/]+)\/media\/([^/]+)\/transcript$/.exec(path);
    if (transcriptMatch) {
      const entry = projects.get(transcriptMatch[1]!);
      const tr = entry?.transcripts[transcriptMatch[2]!];
      if (!tr) return Response.json({ error: { code: "not_found", message: "transcript not found" } }, { status: 404 });
      return Response.json(tr);
    }
    if (/^\/projects\/[^/]+\/media\/[^/]+\/other-input$/.test(path)) {
      return Response.json({ available: false, words: [], gaps: [] });
    }
    return Response.json({ error: { code: "not_found", message: `no route for ${path}` } }, { status: 404 });
  };

  const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetchImpl });
  return { api, projects, fetchImpl, writes };
}

async function connect(api: ScarletClient, ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(api, {
    author: { type: "agent", name: "antigravity" },
    ...ctx,
  });
  const client = new Client({ name: "test-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

describe("project-selection helpers", () => {
  const summary = (id: string, name: string, updatedAt: string, archived = false): ProjectSummary => ({
    id, name, updatedAt, createdAt: updatedAt, archived,
    settings: { fps: 30, width: 1920, height: 1080, aspect: "16:9", background: "#000000" },
    head: null, mediaCount: 0, pendingChanges: 0, openNotes: 0,
  });

  it("picks the most recently updated non-archived project, falling back to archived only when all are archived", () => {
    const old = summary("prj_1", "Old", "2026-11-20T10:00:00.000Z");
    const newest = summary("prj_2", "Newest", "2026-11-28T10:00:00.000Z");
    const archivedNewer = summary("prj_3", "Archived", "2026-11-29T10:00:00.000Z", true);

    expect(sortProjectsNewestFirst([old, newest, archivedNewer]).map(p => p.id)).toEqual(["prj_3", "prj_2", "prj_1"]);
    expect(pickLatestProject([old, newest, archivedNewer])?.id).toBe("prj_2");
    expect(pickLatestProject([archivedNewer])?.id).toBe("prj_3");
    expect(pickLatestProject([])).toBeUndefined();
  });

  it("resolves latest, id, exact name, case-insensitive name, and rejects ambiguity or missing targets", () => {
    const p1 = summary("prj_1", "Demo", "2026-11-27T10:00:00.000Z");
    const p2 = summary("prj_2", "Launch Cut", "2026-11-28T10:00:00.000Z");
    const dup = summary("prj_3", "Demo", "2026-11-26T10:00:00.000Z");

    expect(resolveProjectSelection([p1, p2])).toEqual({ project: p2, followLatest: true });
    expect(resolveProjectSelection([p1, p2], "latest")).toEqual({ project: p2, followLatest: true });
    expect(resolveProjectSelection([p1, p2], "prj_1")).toEqual({ project: p1, followLatest: false });
    expect(resolveProjectSelection([p1, p2], "Launch Cut")).toEqual({ project: p2, followLatest: false });
    expect(resolveProjectSelection([p1, p2], "launch cut")).toEqual({ project: p2, followLatest: false });
    expect(() => resolveProjectSelection([p1, p2, dup], "Demo")).toThrow(/Multiple projects are named "Demo"/);
    expect(() => resolveProjectSelection([p1, p2], "prj_nope")).toThrow(/was not found/);
    expect(() => resolveProjectSelection([])).toThrow(/No projects found/);
  });
});

describe("multi-project MCP server", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("refuses project switching on task-scoped sessions and requires projectId when switching is off", () => {
    const { api } = createMultiProjectApi([makeProject("prj_1", "Past", "2026-11-26T10:00:00.000Z")]);
    const task = Task.parse({
      id: "tsk_1", state: "running", projectId: "prj_1", kind: "edit", agent: "gemini",
      instruction: "Trim pauses", context: {}, createdBy: { type: "human", name: "Editor" },
    });
    expect(() => createScarletMcpServer(api, {
      projectId: "prj_1", taskId: task.id, task, allowProjectSwitch: true, author: { type: "agent", name: "gemini" },
    })).toThrow("Task-scoped MCP sessions cannot switch projects.");
    expect(() => createScarletMcpServer(api, {
      projectId: "latest", author: { type: "agent", name: "antigravity" },
    })).toThrow("projectId is required unless project switching is enabled.");
  });

  const pickerSession = "a46bb7c9-6ba9-403a-b383-08d1a8ffbea4";

  it("google_photos_picker opens an authenticated picker on the active project and only exposes its link and session", async () => {
    const sessionId = pickerSession;
    const pickerUri = "https://photos.google.com/picker/selected";
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      sessionId, pickerUri, pollAfterMs: 1500, token: "private", files: [{ baseUrl: "https://example.test/private" }],
    }));
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch });
    const session = await connect(api, { projectId: "prj_1", allowProjectSwitch: true });
    try {
      const tools = await session.client.listTools();
      expect(tools.tools.find(t => t.name === "google_photos_picker")?.annotations).toMatchObject({
        readOnlyHint: false, idempotentHint: false, openWorldHint: true,
      });
      const result = await session.client.callTool({ name: "google_photos_picker", arguments: {} }) as CallToolResult;
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result))).toEqual({ projectId: "prj_1", sessionId, pickerUri, pollAfterMs: 1500 });
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe("http://127.0.0.1:4199/api/projects/prj_1/google-photos/picker");
      expect(init).toMatchObject({ method: "POST", body: "{}", redirect: "error" });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    } finally { await session.close(); }
  });

  it("google_photos_wait only reads status and returns media IDs after confirmed import", async () => {
    const sessionId = pickerSession;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ state: "waiting", mediaIds: ["not-approved"], files: [{ name: "Private" }] }))
      .mockResolvedValueOnce(Response.json({ state: "importing", mediaIds: ["not-finished"], token: "private" }))
      .mockResolvedValueOnce(Response.json({ state: "done", mediaIds: ["m1", "m2"], downloadUrl: "https://example.test/private" }));
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch });
    const session = await connect(api, { projectId: "prj_1", allowProjectSwitch: true });
    try {
      const tools = await session.client.listTools();
      expect(tools.tools.find(t => t.name === "google_photos_wait")?.annotations?.readOnlyHint).toBe(true);
      const wait = async (timeoutSeconds: number) => {
        const result = await session.client.callTool({ name: "google_photos_wait", arguments: { sessionId, timeoutSeconds } }) as CallToolResult;
        expect(result.isError).toBeFalsy();
        return JSON.parse(textOf(result));
      };
      const target = { projectId: "prj_1", sessionId };
      expect(await wait(0.05)).toEqual({ ...target, state: "waiting", mediaIds: [], timedOut: true });
      expect(await wait(0.05)).toEqual({ ...target, state: "importing", mediaIds: [], timedOut: true });
      expect(await wait(1)).toEqual({ ...target, state: "done", mediaIds: ["m1", "m2"] });
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [url, init] of fetch.mock.calls) {
        expect(String(url)).toBe(`http://127.0.0.1:4199/api/projects/prj_1/google-photos/picker/${sessionId}`);
        expect(init?.method).toBe("GET");
        expect(init?.body).toBeUndefined();
      }
    } finally { await session.close(); }
  });

  it.each(["cancelled", "failed"] as const)("google_photos_wait stops on %s without starting another picker", async state => {
    const error = state === "failed" ? "Reconnect Google Photos in Settings." : undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ state, mediaIds: ["imported"], error, files: ["private"] }));
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch });
    const session = await connect(api, { projectId: "prj_1", allowProjectSwitch: true });
    try {
      const result = await session.client.callTool({ name: "google_photos_wait", arguments: { sessionId: pickerSession } }) as CallToolResult;
      expect(JSON.parse(textOf(result))).toEqual({ projectId: "prj_1", sessionId: pickerSession, state, mediaIds: ["imported"], error });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { await session.close(); }
  });

  it("google_photos tools are available only for authenticated local standalone sessions", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const [baseUrl, token, allowProjectSwitch] of [
      ["http://localhost:4000", undefined, true], ["https://engine.example.test", "tok", true],
      ["http://127.0.0.1:4199", "tok", false],
    ] as const) {
      const api = new ScarletClient({ baseUrl, token, fetch });
      const session = await connect(api, { projectId: "prj_1", allowProjectSwitch });
      try {
        const tools = await session.client.listTools();
        expect(tools.tools.filter(t => t.name.startsWith("google_photos_"))).toEqual([]);
      } finally { await session.close(); }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("google_photos_wait refuses unrecognized session IDs before any network request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch });
    const session = await connect(api, { projectId: "prj_1", allowProjectSwitch: true });
    try {
      const result = await session.client.callTool({ name: "google_photos_wait", arguments: { sessionId: "../picker" } });
      expect(result.isError).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });

  it("google_photos_wait stops polling when the selected project changes", async () => {
    const { fetchImpl } = createMultiProjectApi([
      makeProject("prj_old", "Old", "2026-11-26T10:00:00.000Z"),
      makeProject("prj_new", "New", "2026-11-28T10:00:00.000Z"),
    ]);
    const requests: string[] = [];
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (!path.includes("/google-photos/")) return fetchImpl(input, init);
      requests.push(path);
      return Response.json({ state: "waiting", mediaIds: [] });
    } });
    const session = await connect(api, { projectId: "prj_old", allowProjectSwitch: true });
    try {
      const wait = session.client.callTool({ name: "google_photos_wait", arguments: { sessionId: pickerSession } });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const changed = await session.client.callTool({ name: "project_select", arguments: { projectId: "prj_new" } });
      expect(changed.isError).toBeFalsy();
      expect((await wait).isError).toBe(true);
      expect(requests).toEqual([`/api/projects/prj_old/google-photos/picker/${pickerSession}`]);
    } finally { await session.close(); }
  });

  it("automatically follows newly created projects on project_get and isolates per-project caches", async () => {
    const { api, projects } = createMultiProjectApi([
      makeProject("prj_old", "Past Video", "2026-11-26T10:00:00.000Z", { mediaId: "m_shared", transcriptWord: "pastword" }),
    ]);
    const session = await connect(api, { allowProjectSwitch: true, followLatest: true });
    try {
      const first = JSON.parse(textOf(await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult));
      expect(first).toMatchObject({ id: "prj_old", name: "Past Video" });
      expect(first).not.toHaveProperty("switchedFrom");

      // Read transcript on old project to populate transcript caches.
      const trOld = textOf(await session.client.callTool({ name: "transcript_get", arguments: { mediaId: "m_shared" } }) as CallToolResult);
      expect(trOld).toContain("pastword");

      // A newer project is created while this MCP server stays running (and even shares the same mediaId).
      projects.set("prj_new", makeProject("prj_new", "Latest Video", "2026-11-28T12:00:00.000Z", { mediaId: "m_shared", transcriptWord: "latestword" }));

      // Calling project_get automatically switches to the newer project and resets caches.
      const second = JSON.parse(textOf(await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult));
      expect(second).toMatchObject({
        id: "prj_new",
        name: "Latest Video",
        switchedFrom: { id: "prj_old" },
      });

      const tlNew = JSON.parse(textOf(await session.client.callTool({ name: "timeline_get", arguments: { format: "full" } }) as CallToolResult));
      expect(tlNew.version).toBe("v_prj_new");

      // Transcript read must come from prj_new, never from prj_old's cache!
      const trNew = textOf(await session.client.callTool({ name: "transcript_get", arguments: { mediaId: "m_shared" } }) as CallToolResult);
      expect(trNew).toContain("latestword");
      expect(trNew).not.toContain("pastword");

      // Another newer project appears mid-edit: timeline_get stays on prj_new until project_get or project_select runs.
      projects.set("prj_third", makeProject("prj_third", "Third Video", "2026-11-28T13:00:00.000Z"));
      const tlMidEdit = JSON.parse(textOf(await session.client.callTool({ name: "timeline_get", arguments: { format: "full" } }) as CallToolResult));
      expect(tlMidEdit.version).toBe("v_prj_new");
      const third = JSON.parse(textOf(await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult));
      expect(third).toMatchObject({ id: "prj_third", name: "Third Video", switchedFrom: { id: "prj_new" } });
    } finally {
      await session.close();
    }
  });

  it("when following latest, holds a tool that changes something until the model says which project it means", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T11:00:00.000Z"));
    const { api, projects, writes } = createMultiProjectApi([makeProject("prj_old", "Past Video", "2026-11-26T10:00:00.000Z")]);
    const session = await connect(api, { projectId: "prj_old", allowProjectSwitch: true, followLatest: true });
    const render = () => session.client.callTool({ name: "render_request", arguments: { range: { start: 0, end: 2 } } }) as Promise<CallToolResult>;
    try {
      // The latest project is the one being edited: a change goes in.
      expect(JSON.parse(textOf(await render()))).toMatchObject({ projectId: "prj_old" });
      expect(writes).toEqual(["POST /projects/prj_old/renders"]);

      // The editor makes a new project. A read stays where it was; a change is held, and says what to do.
      projects.set("prj_new", makeProject("prj_new", "Latest Video", "2026-11-28T12:00:00.000Z"));
      vi.setSystemTime(new Date("2026-11-28T12:00:10.000Z"));
      expect(JSON.parse(textOf(await session.client.callTool({ name: "timeline_get", arguments: { format: "full" } }) as CallToolResult)).version).toBe("v_prj_old");
      const held = await render();
      expect(held.isError).toBe(true);
      expect(textOf(held)).toBe(
        'Nothing was changed: render_request was about to change "Past Video" (prj_old), but "Latest Video" (prj_new) is now the latest project. '
        + 'Call project_get to follow "Latest Video", or project_select with projectId "prj_old" to stay on "Past Video", then call render_request again.');
      const importing = await session.client.callTool({ name: "media_import", arguments: { paths: ["/voice.wav"] } }) as CallToolResult;
      expect(importing.isError).toBe(true);
      expect(textOf(importing)).toContain("media_import was about to change");
      // Asked again at once, it is still held: the answer is one of the two calls, not a second try.
      expect((await render()).isError).toBe(true);
      expect(writes).toEqual(["POST /projects/prj_old/renders"]);

      // project_get follows the new project, and the change goes into it.
      expect(JSON.parse(textOf(await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult))).toMatchObject({ id: "prj_new", switchedFrom: { id: "prj_old" } });
      expect(JSON.parse(textOf(await render()))).toMatchObject({ projectId: "prj_new" });
      expect(writes).toEqual(["POST /projects/prj_old/renders", "POST /projects/prj_new/renders"]);

      // A third project appears. project_select stays on the one chosen, and nothing asks again.
      projects.set("prj_third", makeProject("prj_third", "Third Video", "2026-11-28T13:00:00.000Z"));
      vi.setSystemTime(new Date("2026-11-28T13:00:10.000Z"));
      expect((await render()).isError).toBe(true);
      expect(JSON.parse(textOf(await session.client.callTool({ name: "project_select", arguments: { projectId: "prj_new" } }) as CallToolResult))).toMatchObject({ id: "prj_new", followLatest: false });
      expect(JSON.parse(textOf(await render()))).toMatchObject({ projectId: "prj_new" });
      projects.set("prj_fourth", makeProject("prj_fourth", "Fourth Video", "2026-11-28T14:00:00.000Z"));
      vi.setSystemTime(new Date("2026-11-28T14:00:10.000Z"));
      expect(JSON.parse(textOf(await render()))).toMatchObject({ projectId: "prj_new" });
      expect(writes.filter(w => !w.includes("prj_old"))).toEqual(Array(3).fill("POST /projects/prj_new/renders"));
    } finally {
      await session.close();
    }
  });

  it.each([
    { name: "media_import", args: { paths: ["/voice.wav"] }, projectId: "prj_latest" },
    { name: "media_wait", args: { mediaIds: ["m_prj_latest"] }, projectId: undefined },
  ])("does not redirect $name when the selection changes during a project lookup", async ({ name, args, projectId }) => {
    const { api, writes } = createMultiProjectApi([
      makeProject("prj_other", "Other", "2026-11-26T10:00:00.000Z"),
      makeProject("prj_latest", "Latest", "2026-11-28T10:00:00.000Z"),
    ]);
    const session = await connect(api, { projectId, allowProjectSwitch: true, followLatest: true });
    // Hold the import's latest-project check or the wait's initial project lookup.
    const projects = api.projects.bind(api);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const listing = vi.spyOn(api, "projects").mockImplementationOnce(async () => {
      const result = await projects();
      await gate;
      return result;
    });
    try {
      const pending = session.client.callTool({ name, arguments: args });
      await vi.waitFor(() => expect(listing).toHaveBeenCalled());
      const changed = await session.client.callTool({ name: "project_select", arguments: { projectId: "prj_other" } });
      expect(changed.isError).toBeFalsy();
      resume();
      const result = await pending as CallToolResult;
      expect(writes).toEqual([]);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("project changed");
    } finally {
      resume();
      await session.close();
    }
  });

  it("abandons pending imports when the editor switches projects", async () => {
    const { fetchImpl } = createMultiProjectApi([
      makeProject("prj_old", "Old", "2026-11-26T10:00:00.000Z"),
      makeProject("prj_new", "New", "2026-11-28T10:00:00.000Z"),
    ]);
    const requests: string[] = [];
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (!path.endsWith("/import-local")) return fetchImpl(input, init);
      requests.push(path);
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
    } });
    const session = await connect(api, { projectId: "prj_old", allowProjectSwitch: true });
    try {
      const importing = session.client.callTool({ name: "media_import", arguments: { paths: ["/voice.wav", "/next.wav"] } });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const changed = await session.client.callTool({ name: "project_select", arguments: { projectId: "prj_new" } });
      expect(changed.isError).toBeFalsy();
      expect(JSON.parse(textOf(await importing as CallToolResult))).toMatchObject({
        projectId: "prj_old", timedOut: false, media: [{ status: "failed" }, { status: "failed" }],
      });
      expect(requests).toEqual(["/api/projects/prj_old/media/import-local"]);
    } finally {
      await session.close();
    }
  });

  it("when following latest, looks for a newer project at most every few seconds between changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T11:00:00.000Z"));
    const { projects, fetchImpl, writes } = createMultiProjectApi([makeProject("prj_old", "Past Video", "2026-11-26T10:00:00.000Z")]);
    let listings = 0;
    const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: async (input, init) => {
      if (new URL(String(input)).pathname.replace(/^\/api/, "") === "/projects") listings += 1;
      return fetchImpl(input, init);
    } });
    const session = await connect(api, { projectId: "prj_old", allowProjectSwitch: true, followLatest: true });
    const render = () => session.client.callTool({ name: "render_request", arguments: { range: { start: 0, end: 2 } } }) as Promise<CallToolResult>;
    try {
      for (let i = 0; i < 4; i++) expect((await render()).isError).toBeFalsy();
      expect(listings).toBe(1);
      // A project chosen by name is never second-guessed, so nothing is listed for it.
      await session.client.callTool({ name: "project_select", arguments: { projectId: "prj_old" } });
      listings = 0;
      projects.set("prj_new", makeProject("prj_new", "Latest Video", "2026-11-28T12:00:00.000Z"));
      vi.setSystemTime(new Date("2026-11-28T12:00:10.000Z"));
      expect((await render()).isError).toBeFalsy();
      expect(listings).toBe(0);
      expect(writes).toEqual(Array(5).fill("POST /projects/prj_old/renders"));
    } finally {
      await session.close();
    }
  });

  it("starts cleanly with zero projects and lazily resolves when the first project is created", async () => {
    const { api, projects } = createMultiProjectApi([]);
    const session = await connect(api, { allowProjectSwitch: true, followLatest: true });
    try {
      const empty = await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult;
      expect(empty.isError).toBe(true);
      expect(textOf(empty)).toContain("No projects found in Scarlet");

      projects.set("prj_first", makeProject("prj_first", "First Project", "2026-11-28T15:00:00.000Z"));
      const tl = JSON.parse(textOf(await session.client.callTool({ name: "timeline_get", arguments: { format: "full" } }) as CallToolResult));
      expect(tl.version).toBe("v_prj_first");
    } finally {
      await session.close();
    }
  });

  it("alerts pinned standalone sessions when a newer project exists and lets project_list/project_select switch", async () => {
    const { api, projects } = createMultiProjectApi([
      makeProject("prj_old", "Past Project", "2026-11-25T10:00:00.000Z"),
      makeProject("prj_new", "Latest Project", "2026-11-28T10:00:00.000Z"),
      makeProject("prj_arch", "Archived Project", "2026-11-29T10:00:00.000Z", { archived: true }),
    ]);
    // Mirrors an external MCP client (like Antigravity) whose config still passes --project prj_old.
    const session = await connect(api, { projectId: "prj_old", allowProjectSwitch: true, followLatest: false });
    try {
      const pinned = JSON.parse(textOf(await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult));
      expect(pinned).toMatchObject({
        id: "prj_old",
        name: "Past Project",
        newerProject: { id: "prj_new", name: "Latest Project" },
      });
      expect(pinned.newerProject.note).toContain("project_select");

      const listed = JSON.parse(textOf(await session.client.callTool({ name: "project_list", arguments: {} }) as CallToolResult));
      expect(listed).toMatchObject({
        currentProjectId: "prj_old",
        followLatest: false,
        latestProjectId: "prj_new",
      });
      expect(listed.projects.map((p: { id: string }) => p.id)).toEqual(["prj_new", "prj_old"]);

      const withArchived = JSON.parse(textOf(await session.client.callTool({ name: "project_list", arguments: { includeArchived: true } }) as CallToolResult));
      expect(withArchived.projects.map((p: { id: string }) => p.id)).toEqual(["prj_arch", "prj_new", "prj_old"]);

      // Switch to latest project and resume following latest.
      const switched = JSON.parse(textOf(await session.client.callTool({ name: "project_select", arguments: { projectId: "latest" } }) as CallToolResult));
      expect(switched).toMatchObject({
        id: "prj_new",
        name: "Latest Project",
        switched: true,
        previousProjectId: "prj_old",
        followLatest: true,
      });

      // Pin back by name, then delete that project: project_get explains how to switch.
      const back = JSON.parse(textOf(await session.client.callTool({ name: "project_select", arguments: { projectId: "Past Project" } }) as CallToolResult));
      expect(back).toMatchObject({ id: "prj_old", switched: true, followLatest: false });

      projects.delete("prj_old");
      const missing = await session.client.callTool({ name: "project_get", arguments: {} }) as CallToolResult;
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toContain("prj_new");
      expect(textOf(missing)).toContain("project_select");
    } finally {
      await session.close();
    }
  });

  it("exposes project_list and project_select directly even under briefTools harnesses (Gemini/Antigravity)", async () => {
    const { api } = createMultiProjectApi([makeProject("prj_1", "Latest", "2026-11-28T10:00:00.000Z")]);
    const session = await connect(api, { agent: "gemini", allowProjectSwitch: true, followLatest: true });
    try {
      const { tools } = await session.client.listTools();
      const names = tools.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(["project_list", "project_select", "project_get"]));
      expect(tools.find(t => t.name === "project_list")?.annotations?.readOnlyHint).toBe(true);
      expect(tools.find(t => t.name === "project_select")?.annotations?.readOnlyHint).toBe(false);
    } finally {
      await session.close();
    }
  });
});
