// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, ScarletApiError, Task, type ThreadEdit } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { useModelPreferences } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { usePlayerStore } from "../../stores/player";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { RailStore } from "./railStore";

/** How many times a request's turn was drawn, by its thread. */
const drawn = vi.hoisted(() => ({ turns: 0 }));
vi.mock("./Turn", async importOriginal => {
  const mod = await importOriginal<typeof import("./Turn")>();
  const { memo } = await import("react");
  const { type: draw } = mod.Turn as unknown as { type(props: object): React.ReactNode };
  return { ...mod, Turn: memo((props: object) => { drawn.turns++; return draw(props); }) };
});

const REQUESTS = 12;
const EDITS_EACH = 11;

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

/**
 * A long project: a dozen requests with eleven edits each (132 rows in the column), most of them confident graphics that
 * collapse into `+N` rows and some that ask for a look, and a transcription running beside them.
 */
describe("a redraw of the workspace that has nothing to do with the requests", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    usePlayerStore.setState({ rate: 1 });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function open() {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const timeline = structuredClone(db.timelines[project.head!]!);
    const lead = timeline.tracks[0]!.clips[0]!;
    if (lead.kind === "media") lead.sourceOut = lead.sourceIn + 3600;
    const base = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const changes: Change[] = [];
    const tasks: Task[] = [];
    const editsOf = new Map<string, Omit<ThreadEdit, "at">[]>();
    for (let r = 0; r < REQUESTS; r++) {
      const at = new Date(Date.UTC(2026, 10, 24, 10, r)).toISOString();
      const change: Change = { ...base, id: `chg_${r}`, state: "approved", taskId: `task_${r}`, appliedVersion: project.head!,
        appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: at, description: `Request ${r}.`, ops: [] };
      changes.push(change);
      tasks.push(Task.parse({ id: `task_${r}`, projectId: PRJ, kind: "edit", agent: "claude", instruction: `Request ${r}`, state: "done",
        createdBy: { type: "human", name: "Editor" }, changeIds: [change.id], createdAt: at }));
      editsOf.set(change.id, Array.from({ length: EDITS_EACH }, (_, spot) => {
        const start = r * 200 + spot * 15;
        return { changeId: change.id, spot, label: `Title ${r}.${spot}`, range: { start, end: start + 3 }, kind: spot % 4 === 0 ? "zoom" as const : "graphic" as const,
          previous: [], ...(spot === 1 && { check: "Is this the right name?" }) };
      }));
    }
    const transcribe = (fraction: number) => Task.parse({ id: "task_words", projectId: PRJ, kind: "transcribe", agent: "claude", instruction: "Transcribe",
      state: "running", createdBy: { type: "human", name: "Editor" }, createdAt: "2026-11-24T09:00:00.000Z", progress: { stage: "transcribing", fraction } });
    const threads = buildThreads({ changes, tasks, notes: [] });
    const data: ProjectData = {
      id: PRJ, project, timeline, media: project.media, changes, notes: [], renders: db.renders,
      tasks: [...tasks, transcribe(0.1)], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: editsOf.get(threads.find(t => t.id === threadId)?.changes[0]?.id ?? "") ?? [],
    }));
    vi.spyOn(api, "createTask").mockRejectedValue(new Error("Not asked"));
    // Every column the workspace reads, and every one of them it had to build anew.
    const views = new Set<object>();
    let reads = 0;
    const view = RailStore.prototype.view;
    vi.spyOn(RailStore.prototype, "view").mockImplementation(function (this: RailStore) {
      const built = view.call(this);
      reads++;
      views.add(built);
      return built;
    });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    for (let i = 0; i < 4; i++) await act(async () => {});
    return { transcribe, views, reads: () => reads };
  }

  const rows = () => container.querySelectorAll(".review-rail li").length;
  const chat = () => container.querySelector(".simple-chat")?.innerHTML ?? "";
  const column = () => container.querySelector(".review-rail")?.innerHTML ?? "";

  it("shows the latest working step without rebuilding the list, or drawing its rows again, on each progress event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { views, reads } = await open();
    const task = Task.parse({ id: "busy", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Tighten the interview", state: "running", createdBy: { type: "human", name: "Editor" },
      createdAt: "2026-11-24T11:00:00.000Z" });
    await act(async () => useProjectStore.getState().applyEvent({ type: "task.updated", projectId: PRJ, task }));
    const progress = (text: string, activity?: string) => act(async () => useProjectStore.getState().applyEvent({
      type: "task.event", projectId: PRJ, taskId: task.id,
      event: { type: "log", text, data: { kind: "editor_progress", activity }, at: "2026-11-24T11:01:00.000Z" },
    }));
    const step = () => container.querySelector(".review-work-step")?.textContent;
    await progress("I will tighten the interview.");
    await progress("Kept the first take.", "Checking opening");
    expect(step()).toContain("Checking opening");
    // Within a second the workspace asks for a preview and Working's count ends its bump, and the column is drawn again for
    // each. A slow machine used to reach them in the middle of the count.
    await act(async () => { vi.advanceTimersByTime(1_000); });
    for (let i = 0; i < 4; i++) await act(async () => {});
    const before = views.size, readsBefore = reads();
    await progress("Removed the pause.", "Checking ending");
    expect(step()).toContain("Checking ending");
    expect(step()).not.toContain("Checking opening");
    expect(views.size).toBe(before);
    // The column reads its rows each time it is drawn: a step is said where it stands, and nothing else is drawn for it.
    expect(reads()).toBe(readsBefore);
  });

  it("draws no request again and builds the column once, as a transcription moves on", async () => {
    const { transcribe, views, reads } = await open();
    expect(rows()).toBeGreaterThan(10);
    const before = { chat: chat(), column: column() };
    const turnsBefore = drawn.turns, viewsBefore = views.size, readsBefore = reads();
    const started = performance.now(), cpu = process.cpuUsage();
    const TICKS = 20;
    for (let tick = 1; tick <= TICKS; tick++) {
      await act(async () => {
        useProjectStore.setState(s => ({ current: s.current && { ...s.current,
          tasks: s.current.tasks.map(t => t.id === "task_words" ? transcribe(0.1 + tick * 0.04) : t) } }));
      });
    }
    const ms = performance.now() - started, used = process.cpuUsage(cpu);
    const turns = drawn.turns - turnsBefore, built = views.size - viewsBefore, read = reads() - readsBefore;
    console.log(`[redraws] ${REQUESTS} requests, ${REQUESTS * EDITS_EACH} edits, ${TICKS} transcription ticks: ${turns} turn draws, ${read} column reads, ${built} column builds, ${ms.toFixed(0)} ms wall, ${((used.user + used.system) / 1000).toFixed(0)} ms CPU`);
    // Nothing on screen changed.
    expect({ chat: chat(), column: column() }).toEqual(before);
    expect(turns).toBe(0);
    expect(built).toBe(0);
  });

  it("draws no request again for a redraw of the workspace alone, and draws them all for what they show", async () => {
    const { views } = await open();
    const before = { chat: chat(), column: column() };
    const turnsBefore = drawn.turns, viewsBefore = views.size;
    const started = performance.now(), cpu = process.cpuUsage();
    const TOGGLES = 20;
    // The agent setup's flag redraws the workspace and nothing the chat draws from.
    for (let i = 0; i < TOGGLES; i++) await act(async () => { useUiStore.setState({ agentSetupOpen: i % 2 === 0 }); });
    await act(async () => { useUiStore.setState({ agentSetupOpen: false }); });
    const ms = performance.now() - started, used = process.cpuUsage(cpu);
    const turns = drawn.turns - turnsBefore, built = views.size - viewsBefore;
    console.log(`[redraws] ${REQUESTS} requests, ${TOGGLES + 1} workspace redraws: ${turns} turn draws, ${built} column builds, ${ms.toFixed(0)} ms wall, ${((used.user + used.system) / 1000).toFixed(0)} ms CPU`);
    expect({ chat: chat(), column: column() }).toEqual(before);
    expect(turns).toBe(0);
    expect(built).toBe(0);
  });

  it("retries with the newly selected model without redrawing every conversation on a model switch", async () => {
    useUiStore.setState({ agent: { agent: "claude", model: "opus" } });
    await open();
    const retryTask = vi.fn().mockResolvedValue(undefined);
    const failed = Task.parse({ id: "failed", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Review this interview",
      state: "failed", error: "Connection lost", createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T11:00:00.000Z" });
    await act(async () => {
      useProjectStore.setState(s => ({ retryTask, current: s.current && { ...s.current, tasks: [...s.current.tasks, failed] } }));
    });
    const recover = container.querySelector<HTMLButtonElement>('.unit[data-run="failed"] .req-recover')!;
    expect(recover).toBeTruthy();
    const before = drawn.turns;
    await act(async () => useUiStore.setState({ agent: { agent: "claude", model: "sonnet" } }));
    expect(container.querySelector(".simple-model")?.getAttribute("aria-label")).toContain("Sonnet");
    expect(drawn.turns).toBe(before);
    await act(async () => recover.click());
    expect(retryTask).toHaveBeenCalledWith(failed.id, { agent: "claude", model: "sonnet" });
    const choose = (agent: "codex" | "ollama", model: string) => act(async () => {
      useProjectStore.setState(s => ({ current: s.current && { ...s.current,
        project: { ...s.current.project, chatModel: { agent, model } } } }));
    });
    await choose("codex", "gpt-6-astra");
    await act(async () => recover.click());
    expect(retryTask).toHaveBeenLastCalledWith(failed.id, { agent: "codex", model: "gpt-6-astra" });
    await choose("ollama", "offline");
    expect(recover.isConnected).toBe(false);
    expect(retryTask).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.unit[data-run="failed"] [aria-label="Retry with another model"]')).toBeTruthy();
  });

  async function failEdit(error: string, resume = false) {
    await open();
    const retryTask = vi.fn().mockResolvedValue(undefined);
    const [first, other] = onlineAgents(useHostsStore.getState().hosts);
    const pinned = { agent: first!.id, model: first!.defaultModel };
    const failed = Task.parse({ id: "blocked", projectId: PRJ, kind: "edit", ...pinned,
      instruction: "Shorten the interview", state: "failed", error, resumeRootId: resume ? "earlier" : undefined,
      createdBy: { type: "human", name: "Editor" }, createdAt: "2026-11-24T11:00:00.000Z" });
    await act(async () => {
      useHostsStore.setState({ refreshQuota: vi.fn().mockResolvedValue(undefined) });
      useProjectStore.setState(s => ({ retryTask, current: s.current && {
        ...s.current, project: { ...s.current.project, chatModel: pinned },
        tasks: [...s.current.tasks, failed],
      } }));
    });
    const run = container.querySelector<HTMLElement>(`.unit[data-run="${failed.resumeRootId ?? failed.id}"]`)!;
    return { retryTask, run, pinned, other: other! };
  }

  async function failReviewFix() {
    const device = "22222222-2222-4222-8222-222222222222";
    localStorage.setItem("scarlet.device." + device, "Studio");
    vi.spyOn(client, "activeDevice", "get").mockReturnValue(device);
    await open();
    const retryTask = vi.fn().mockResolvedValue(undefined);
    const pinned = { agent: "claude" as const, model: "missing" };
    const repair = Task.parse({ id: "repair", projectId: PRJ, kind: "edit", ...pinned,
      instruction: "Fix problems found in final review", state: "failed", error: "Missing isn’t available on Studio.",
      createdBy: { type: "scarlet", name: "Scarlet" }, createdAt: "2026-11-24T11:00:00.000Z",
      context: { threadId: "task_0", reviewRepair: { reviewId: "check", version: "v1", asked: "Request 0",
        answers: [], findings: [{ start: 1, check: "A repeated word." }] } } });
    await act(async () => {
      useHostsStore.setState({ refreshQuota: vi.fn().mockResolvedValue(undefined) });
      useProjectStore.setState(s => ({ retryTask, current: s.current && { ...s.current,
        project: { ...s.current.project, chatModel: pinned }, tasks: [...s.current.tasks, repair] } }));
    });
    return { retryTask, pinned, run: container.querySelector<HTMLElement>('.unit[data-run="repair"]')! };
  }

  it("keeps the edit and offers another model from the same provider for just the failed review fixes", async () => {
    const { run, pinned, retryTask } = await failReviewFix();
    expect(run.textContent).toContain("Your edit is saved");
    expect(run.textContent).toContain("Couldn’t apply review fixes");
    expect(run.textContent).not.toMatch(/Nothing saved|Fix problems found in final review/);
    expect(run.textContent?.match(/available/gi)).toHaveLength(1);
    expect(run.textContent).toContain("Studio");
    expect([...run.querySelectorAll("button")].some(b => b.textContent === "Retry")).toBe(false);
    await act(async () => run.querySelector<HTMLButtonElement>('[aria-label="Retry with another model"]')!.click());
    const rows = [...run.querySelectorAll<HTMLButtonElement>('[aria-label="Models"] [role="radio"]')];
    await act(async () => rows.find(row => row.textContent?.includes("Opus"))!.click());
    expect(retryTask).not.toHaveBeenCalled();
    await act(async () => [...run.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Retry")!.click());
    expect(retryTask).toHaveBeenCalledExactlyOnceWith("repair", { agent: "claude", model: "opus" });
    expect(useProjectStore.getState().current?.project.chatModel).toEqual(pinned);
  });

  it("clears the old model warning and retries only the review fixes with the new project selection", async () => {
    const { run, retryTask } = await failReviewFix();
    const pick = { agent: "claude" as const, model: "opus" };
    await act(async () => useProjectStore.setState(s => ({ current: s.current && { ...s.current,
      project: { ...s.current.project, chatModel: pick }, savingModel: true } })));
    expect(run.textContent).not.toMatch(/isn’t available|unavailable/);
    expect(run.querySelector('[aria-label="Retry with another model"]')).toBeNull();
    const retry = [...run.querySelectorAll("button")].find(b => b.textContent === "Retry")!;
    expect(retry.disabled).toBe(true);
    await act(async () => useProjectStore.setState(s => ({ current: s.current && { ...s.current, savingModel: false } })));
    await act(async () => retry.click());
    expect(retryTask).toHaveBeenCalledExactlyOnceWith("repair", pick);
    expect(api.createTask).not.toHaveBeenCalled();
  });

  it("offers a model that can handle the review fixes when the new selection needs missing helpers", async () => {
    const { run } = await failReviewFix();
    await act(async () => {
      useHostsStore.setState(s => ({ modelSettings: { listening: "codex:missing", watching: "codex:missing" },
        hosts: s.hosts.map(h => ({ ...h, agents: h.agents.map(a => a.id === "gemini" ? {
          ...a, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"],
        } : a) })) }));
      useProjectStore.setState(s => ({ current: s.current && { ...s.current,
        project: { ...s.current.project, chatModel: { agent: "claude", model: "opus" } } } }));
    });
    expect(run.textContent?.match(/available/gi)).toHaveLength(1);
    expect(run.textContent).toMatch(/Vision.*Hearing/);
    await act(async () => run.querySelector<HTMLButtonElement>('[aria-label="Retry with another model"]')!.click());
    const models = run.querySelector('[aria-label="Models"]')!;
    expect(models.textContent).toContain("gemini-4-neon");
    expect(models.textContent).not.toContain("Opus");
  });

  it.each(["project", "helper", "one-off model", "account", "project availability"])("clears the single retry error after a %s change", async change => {
    const { run, retryTask } = await failReviewFix();
    retryTask.mockRejectedValueOnce(new ScarletApiError(409, "selected_model_unavailable", "Opus isn’t available on Studio."));
    await act(async () => run.querySelector<HTMLButtonElement>('[aria-label="Retry with another model"]')!.click());
    await act(async () => [...run.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes("Opus"))!.click());
    await act(async () => [...run.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Retry")!.click());
    expect(run.textContent).toContain("Opus isn’t available on Studio.");
    expect(run.textContent?.match(/available/gi)).toHaveLength(1);
    await act(async () => useHostsStore.setState(s => ({ hosts: s.hosts.map(h => ({ ...h, lastSeenAt: new Date().toISOString() })) })));
    expect(run.textContent).toContain("Opus isn’t available on Studio.");
    await act(async () => {
      if (change === "project") useProjectStore.setState(s => ({ current: s.current && { ...s.current,
        project: { ...s.current.project, chatModel: { agent: "claude", model: "sonnet" } } } }));
      else if (change === "helper") useHostsStore.setState({ modelSettings: { watching: "off" } });
      else useHostsStore.setState(s => ({ hosts: s.hosts.map(h => ({ ...h, agents: h.agents.map(a => {
        if (a.id !== "claude") return a;
        if (change === "account") return { ...a, loggedIn: false };
        if (change === "project availability") return { ...a, models: [...a.models ?? [], "missing"] };
        return { ...a, model: "sonnet", models: ["sonnet"] };
      }) })) }));
    });
    expect(run.textContent).not.toContain("Opus isn’t available on Studio.");
    if (change === "project" || change === "project availability") expect(run.textContent).not.toMatch(/available/);
  });

  it("keeps a regular retry for a connection failure", async () => {
    const { run } = await failEdit("Connection lost");
    expect(run.querySelector(".req-recover")?.textContent).toBe("Retry");
    expect(run.querySelector('[aria-label="Retry with another model"]')).toBeNull();
  });

  it("offers a one-request model choice at a limit and waits for the editor to pick it", async () => {
    const { retryTask, run, pinned, other } = await failEdit("You’ve hit your usage limit");
    const before = useUiStore.getState().agent;
    await act(async () => run.querySelector<HTMLButtonElement>('[aria-label="Retry with another model"]')!.click());
    const rows = [...run.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(rows.length).toBeGreaterThan(0);
    // Exclude both the account that hit its limit and the signed-out provider.
    expect(rows.every(row => row.getAttribute("aria-label")?.includes(AGENT_LABEL[other.id]!))).toBe(true);
    expect(retryTask).not.toHaveBeenCalled();
    const selected = rows[0]!;
    const model = other.models.find(id => selected.textContent?.includes(id));
    expect(model).toBeTruthy();
    await act(async () => selected.click());
    expect(retryTask).not.toHaveBeenCalled();
    const retry = [...run.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Retry")!;
    await act(async () => retry.click());
    expect(run.querySelector('[role="dialog"]')).toBeNull();
    expect(retryTask).toHaveBeenCalledExactlyOnceWith("blocked", { agent: other.id, model });
    expect(useProjectStore.getState().current?.project.chatModel).toEqual(pinned);
    expect(useUiStore.getState().agent).toEqual(before);
    expect(api.createTask).not.toHaveBeenCalled();
  });

  it("offers the provider's other models when only the request's own model has reached its limit", async () => {
    const { retryTask, run } = await failEdit("You've hit your Opus limit · resets 10:35pm (America/Los_Angeles)");
    expect(run.textContent).toContain("This model has reached its usage limit.");
    // Claude is the only one signed in, and its usage says nothing of a single model's limit.
    const claude = (remainingPercent: number) => act(async () => useHostsStore.setState(s => ({ hosts: s.hosts.map(h => ({ ...h, agents: h.agents.map(a => a.id === "claude"
      ? { ...a, models: ["opus", "opus[1m]", "sonnet"], quota: { fetchedAt: new Date().toISOString(), buckets: [{ id: "5h", label: "5-hour", remainingPercent }] } }
      : { ...a, loggedIn: false }) })) })));
    useModelPreferences.setState({ shown: ["claude:sonnet"] });
    await claude(70);
    await act(async () => run.querySelector<HTMLButtonElement>('[aria-label="Retry with another model"]')!.click());
    // The limit names no version of Opus, so the larger one isn't offered either.
    const rows = [...run.querySelectorAll<HTMLButtonElement>('[aria-label="Models"] [role="radio"]')];
    expect(rows.map(row => row.textContent)).toEqual([expect.stringContaining("Sonnet")]);
    await act(async () => rows[0]!.click());
    await act(async () => [...run.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Retry")!.click());
    expect(retryTask).toHaveBeenCalledExactlyOnceWith("blocked", { agent: "claude", model: "sonnet" });
    // With the account's own allowance gone too, none of its models would work.
    await claude(0);
    expect(run.querySelector('[aria-label="Retry with another model"]')).toBeNull();
  });

  it("lets the editor tune a single resume without changing project preferences", async () => {
    const { retryTask, run, pinned, other } = await failEdit("Please sign in again", true);
    const options = { efforts: [{ id: "first" }, { id: "second" }], speeds: [{ id: "express" }] };
    const keys = other.models.map(model => `${other.id}:${model}`);
    const tuningByModel = Object.fromEntries(keys.map(key => [JSON.stringify([PRJ, key]), { effort: options.efforts[0]!.id }]));
    await act(async () => {
      useModelPreferences.setState({ tuningByModel });
      useHostsStore.setState(s => ({ hosts: s.hosts.map(host => ({
        ...host, agents: host.agents.map(agent => agent.id === other.id
          ? { ...agent, modelOptions: Object.fromEntries(other.models.map(model => [model, options])) } : agent),
      })) }));
    });
    const trigger = run.querySelector<HTMLButtonElement>('[aria-label="Resume with another model"]')!;
    await act(async () => trigger.click());
    const dialog = run.querySelector<HTMLElement>('[role="dialog"]')!;
    const confirm = [...dialog.querySelectorAll("button")].find(button => button.textContent === "Resume")!;
    expect(confirm.disabled).toBe(true);
    const selected = dialog.querySelector<HTMLButtonElement>('[aria-label="Models"] [role="radio"]')!;
    const model = other.models.find(id => selected.textContent?.includes(id));
    expect(model).toBeTruthy();
    await act(async () => selected.click());
    await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label^="Tune "]')!.click());
    const efforts = dialog.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]');
    expect(efforts[0]!.getAttribute("aria-checked")).toBe("true");
    await act(async () => efforts[1]!.click());
    await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Speed"] [role="radio"]:last-child')!.click());
    expect(retryTask).not.toHaveBeenCalled();
    await act(async () => confirm.click());
    expect(retryTask).toHaveBeenCalledExactlyOnceWith("blocked", {
      agent: other.id, model, effort: options.efforts[1]!.id, serviceTier: options.speeds[0]!.id,
    });
    expect(useProjectStore.getState().current?.project.chatModel).toEqual(pinned);
    expect(useModelPreferences.getState().tuningByModel).toEqual(tuningByModel);
  });

  it("opens sign-in without sending the request again and keeps Resume for an interrupted attempt", async () => {
    const { retryTask, run } = await failEdit("Please sign in again", true);
    expect(run.querySelector('[aria-label="Resume with another model"]')).toBeTruthy();
    const signIn = [...run.querySelectorAll("button")].find(button => button.textContent === "Sign in")!;
    await act(async () => signIn.click());
    expect(useUiStore.getState().agentSetupOpen).toBe(true);
    expect(retryTask).not.toHaveBeenCalled();
  });

  it("shows sign-in guidance on a linked computer and keeps the option to retry elsewhere", async () => {
    const device = "22222222-2222-4222-8222-222222222222";
    localStorage.setItem("scarlet.device." + device, "Studio");
    vi.spyOn(client, "activeDevice", "get").mockReturnValue(device);
    const { run, retryTask } = await failEdit("Please sign in again");
    expect(run.textContent).toContain("Sign in on Studio");
    expect(run.querySelector('[aria-label="Retry with another model"]')).toBeTruthy();
    expect([...run.querySelectorAll("button")].some(b => b.textContent === "Sign in")).toBe(false);
    expect(retryTask).not.toHaveBeenCalled();
  });

  it("offers model setup when the only other signed-in provider is also out of quota", async () => {
    const { retryTask, run, other } = await failEdit("HTTP 429");
    const quota = { fetchedAt: new Date().toISOString(), buckets: [{ id: "5h", label: "5-hour", remainingPercent: 0 }] };
    await act(async () => useHostsStore.setState(s => ({ hosts: s.hosts.map(host => ({
      ...host, agents: host.agents.map(agent => agent.id === other.id ? { ...agent, quota } : agent),
    })) })));
    expect(run.querySelector('[aria-label="Retry with another model"]')).toBeNull();
    const manage = [...run.querySelectorAll("button")].find(button => button.textContent === "Manage models")!;
    await act(async () => manage.click());
    expect(useUiStore.getState().agentSetupOpen).toBe("models");
    expect(retryTask).not.toHaveBeenCalled();
  });

  it("still draws every request again when what they show changes", async () => {
    await open();
    const turnsBefore = drawn.turns;
    // A new request Scarlet takes up next changes what each request says of the one in line.
    await act(async () => {
      useProjectStore.setState(s => ({ current: s.current && { ...s.current, tasks: [...s.current.tasks, Task.parse({ id: "task_next", projectId: PRJ, kind: "edit",
        agent: "claude", instruction: "Next one", state: "queued", createdBy: { type: "human", name: "Editor" }, createdAt: "2026-11-24T11:00:00.000Z" })] } }));
    });
    expect(drawn.turns - turnsBefore).toBeGreaterThanOrEqual(REQUESTS);
  });
});
