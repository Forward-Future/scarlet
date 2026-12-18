import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Change, makeMediaClip, makeTrack, timelineFromKeepRanges, type Timeline } from "../../packages/timeline/src/index.ts";
import { Task } from "../../packages/shared/src/tasks.ts";
import { historyPath, merge, report, requestStats, reviewOutcomes, summarize, type History, type ProjectData } from "../src/inUse.ts";
import { writeJson } from "../src/paths.ts";

const timeline = (version: string): Timeline => ({ ...timelineFromKeepRanges("prj", "interview", [{ start: 0, end: 600 }]), version });
const scarlet = { type: "agent", name: "Scarlet" } as const;
const at = (day: number, seconds = 0) => new Date(Date.UTC(2026, 10, day, 12, 0, seconds)).toISOString();

function task(id: string, fields: Record<string, unknown> = {}): Task {
  return Task.parse({ id, projectId: "prj", kind: "edit", agent: "codex", instruction: "Tighten it", state: "done", createdAt: at(17), createdBy: { type: "human", name: "Editor" },
    model: "gpt-6.2-sol", ...fields, context: { threadId: "req", ...(fields.context as object) } });
}

function project(changes: Change[], tasks: Task[], extra: Partial<ProjectData> = {}): ProjectData {
  const versions = [...new Set(changes.map(c => c.toVersion))];
  return {
    id: "prj", name: "Interview", head: versions.at(-1) ?? null, fps: 30, changes, tasks, notes: [],
    links: versions.map((version, i) => ({ version, parent: versions[i - 1] ?? null, createdAt: changes.find(c => c.toVersion === version)!.createdAt })),
    tokens: new Map(), durations: new Map(), read: timeline, ...extra,
  };
}

describe("what the editor did with Scarlet's edits", () => {
  const batch = Change.parse({ id: "batch", projectId: "prj", threadId: "req", taskId: "req", fromVersion: "v0", toVersion: "v1", state: "approved",
    description: "Tighten the interview", author: scarlet, createdAt: at(17),
    timelineEdits: [
      { label: "Punch in", range: { start: 10, end: 12 }, check: "Look at the headroom" },
      { label: "Caption the name", range: { start: 20, end: 22 }, check: "Check the spelling" },
      { label: "Mute the cough", range: { start: 30, end: 31 } },
      { label: "Hold the chart", range: { start: 40, end: 42 } },
    ],
    kept: [{ spot: 0, threadId: "req", at: at(17, 30) }] });
  const revision = Change.parse({ ...batch, id: "revision", taskId: "rev", fromVersion: "v1", toVersion: "v2", createdAt: at(18), kept: [{ spot: 0, threadId: "req", at: at(18, 30) }],
    timelineEdits: [{ label: "Caption the name, spelled right", range: { start: 20, end: 22 }, replaces: { changeId: "batch", spot: 1 } }] });
  const rejection = Change.parse({ ...batch, id: "rejection", taskId: undefined, kept: undefined, fromVersion: "v2", toVersion: "v3", createdAt: at(19), rejects: true,
    timelineEdits: [{ label: "Mute the cough", range: { start: 30, end: 31 }, replaces: { changeId: "batch", spot: 2 } }] });
  const tasks = [task("req"), task("rev", { createdAt: at(17, 40), instruction: "Spell it Berman", context: { changeId: "batch", editIndex: 1 } })];

  it("counts a flagged edit kept, a flagged edit revised and an unflagged edit rejected, each once", () => {
    const { decisions, revisions } = reviewOutcomes(project([batch, revision, rejection], tasks));
    expect(decisions.map(d => [d.kind, d.flagged, d.outcome])).toEqual([
      ["edit", true, "kept"], ["edit", true, "revised"], ["edit", false, "rejected"], ["edit", false, "waiting"],
    ]);
    expect(revisions.map(r => [r.task, r.of, r.outcome])).toEqual([["rev", "edit", "kept"]]);
    expect(summarize(decisions, revisions)).toEqual({
      forYou: { sent: 2, waiting: 0, decided: 2, changed: 1, kept: 1 },
      missed: { changed: 2, sentFirst: 1 },
      revisions: { asked: 1, kept: 1, again: 0, rejected: 0, waiting: 0, gone: 0 },
      todos: 0,
    });
  });

  it("calls a second revision of the same edit a revision sent back again", () => {
    const again = task("again", { createdAt: at(18, 40), instruction: "Smaller", context: { changeId: "revision", editIndex: 0 } });
    const second = Change.parse({ ...revision, id: "second", taskId: "again", fromVersion: "v2", toVersion: "v2b", createdAt: at(18, 50), kept: undefined,
      timelineEdits: [{ label: "Caption the name, smaller", range: { start: 20, end: 22 }, replaces: { changeId: "revision", spot: 0 } }] });
    const { revisions } = reviewOutcomes(project([batch, revision, second], [...tasks, again]));
    expect(revisions.map(r => [r.task, r.outcome])).toEqual([["rev", "revised again"], ["again", "waiting"]]);
  });
});

// “Add it” on six spots for B-roll read as six edits the editor corrected (2026-11-30).
describe("a To do the editor had Scarlet do", () => {
  const marker = { id: "m_broll", time: 80, kind: "todo" as const, text: "Show an online checkout", resolved: false };
  const clip = makeMediaClip("broll", 0, 5, 80, { id: "clip_broll", volume: 0 });
  const v1: Timeline = { ...timeline("v1"), markers: [marker] };
  const v2: Timeline = { ...v1, version: "v2", tracks: [...v1.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [clip] }], markers: [{ ...marker, resolved: true }] };
  const v3: Timeline = { ...v2, version: "v3", tracks: v1.tracks };
  const versions: Record<string, Timeline> = { v1, v2, v3 };
  const todos = Change.parse({ id: "todos", projectId: "prj", threadId: "req", taskId: "req", fromVersion: "v0", toVersion: "v1", state: "approved",
    description: "Marked a B-roll idea", author: scarlet, createdAt: at(17), ops: [{ op: "addMarker", marker }],
    timelineEdits: [{ label: "Online checkout", range: { start: 80, end: 80 } }] });
  const add = Change.parse({ id: "add", projectId: "prj", threadId: "req", taskId: "addit", fromVersion: "v1", toVersion: "v2", state: "approved",
    description: "Added the checkout", author: scarlet, createdAt: at(18),
    ops: [{ op: "addTrack", track: { id: "v2_broll", kind: "video", name: "B-roll", clips: [] } }, { op: "addClip", trackId: "v2_broll", clip },
      { op: "updateMarker", markerId: "m_broll", patch: { resolved: true } }],
    timelineEdits: [{ label: "Online checkout", range: { start: 80, end: 85 }, replaces: { changeId: "todos", spot: 0 } }] });
  const addIt = task("addit", { createdAt: at(17, 40), instruction: "Add it", context: { changeId: "todos", editIndex: 0, message: "Add it" } });

  it("counts it apart from the revisions, and judges the edit it made as Scarlet's own", () => {
    const data = project([todos, add], [task("req"), addIt], { read: v => versions[v] });
    const { decisions, revisions } = reviewOutcomes(data);
    expect(revisions.map(r => [r.task, r.of, r.outcome])).toEqual([["addit", "todo", "waiting"]]);
    expect(decisions.map(d => [d.id, d.flagged, d.outcome])).toContainEqual(["prj/add#0", false, "waiting"]);
    expect(summarize(decisions, revisions)).toMatchObject({ missed: { changed: 0 }, revisions: { asked: 0 }, todos: 1 });
    expect(report([data], decisions, revisions, [])).toContain("To dos done for you 1");
    expect(requestStats(data, new Set(["addit"])).find(r => r.task === "addit")).toMatchObject({ kind: "to do" });
    // A later request about the edit it made is a revision of Scarlet's work.
    const shorter = task("shorter", { createdAt: at(18, 30), instruction: "Shorter", context: { changeId: "add", editIndex: 0 } });
    const trim = Change.parse({ ...add, id: "trim", taskId: "shorter", fromVersion: "v2", toVersion: "v3", createdAt: at(18, 40), ops: [],
      timelineEdits: [{ label: "Online checkout, shorter", range: { start: 80, end: 83 }, replaces: { changeId: "add", spot: 0 } }] });
    const again = reviewOutcomes(project([todos, add, trim], [task("req"), addIt, shorter], { read: v => versions[v] }));
    expect(again.revisions.map(r => [r.task, r.of])).toEqual([["addit", "todo"], ["shorter", "edit"]]);
  });
  it("counts a request about a To do Scarlet hasn't done yet as waiting on Scarlet, not a revision", () => {
    const { revisions } = reviewOutcomes(project([todos], [task("req"), addIt], { read: v => versions[v] }));
    expect(revisions.map(r => [r.task, r.of, r.outcome])).toEqual([["addit", "todo", "waiting"]]);
  });
});

describe("what the editor did with a pass's calls", () => {
  const pass = Change.parse({ id: "pass", projectId: "prj", threadId: "req", taskId: "req", intent: "suggestion", fromVersion: "v0", toVersion: "v1",
    state: "ready", description: "Review 3 cuts", author: scarlet, createdAt: at(17),
    cutReasons: [{ start: 10, end: 11, reason: "Restart" }, { start: 20, end: 21, reason: "Pause" }, { start: 30, end: 31, reason: "Filler" }],
    cutAssessments: [
      { index: 0, start: 10, end: 11, verdict: "ask", reason: "Which take?", askOrder: 1 },
      { index: 1, start: 20, end: 21, verdict: "ask", reason: "Does the pause land?", askOrder: 2, revised: true },
      { index: 2, start: 30, end: 31, verdict: "cut", reason: "A clear filler" },
    ],
    cutChoices: [{ index: 0, start: 10, end: 11, choice: "cut" }, { index: 1, start: 20, end: 21, choice: "keep" }] });
  const sentBack = task("back", { createdAt: at(17, 40), instruction: "Leave a breath", context: { changeId: "pass", cutIndex: 1 } });

  it("counts every call as sent to the editor, and a call sent back as revised, with the revision's own outcome", () => {
    const { decisions, revisions } = reviewOutcomes(project([pass], [task("req", { context: { dialogueOperation: "first-cut" } }), sentBack]));
    expect(decisions.map(d => [d.kind, d.flagged, d.outcome])).toEqual([["call", true, "kept"], ["call", true, "revised"]]);
    expect(revisions.map(r => [r.task, r.of, r.outcome])).toEqual([["back", "call", "rejected"]]);
  });
});

describe("speed and tokens", () => {
  it("measures a first cut across its resumed attempt and the checks it started", () => {
    const root = task("req", { kind: "edit", createdAt: at(17), workedMs: 600_000, finishedAt: at(17, 59), state: "failed", context: { dialogueOperation: "first-cut" } });
    const resumed = task("req2", { createdAt: at(17, 30), resumeRootId: "req", workedMs: 300_000, finishedAt: at(18), state: "done", effort: "high",
      context: { dialogueOperation: "first-cut" } });
    const check = task("chk", { kind: "area_check", createdAt: at(17, 20), context: { checksTaskId: "req" } });
    const reject = task("rej", { createdAt: at(18, 10), instruction: "The editor rejected edit 2.", context: { message: "Reject edit", changeId: "set", editIndex: 0 } });
    const setUp = Change.parse({ id: "set", projectId: "prj", threadId: "req", taskId: "req", fromVersion: "v0", toVersion: "v1", state: "approved",
      description: "Set up the recording", author: scarlet, createdAt: at(17, 10) });
    const part = Change.parse({ ...setUp, id: "part", toVersion: "v2", createdAt: at(17, 45), cutReasons: [{ start: 1, end: 2, reason: "Pause" }],
      firstDecisionPreview: { index: 0, renderId: "r", queuedAt: at(17, 46), briefToPlayableMs: 300_000 } });
    // The cut plays 10 minutes of a 30-minute recording, which it read whole.
    const data = project([setUp, part], [root, resumed, check, reject], {
      tokens: new Map([["req", 1_000_000], ["req2", 500_000], ["chk", 100_000]]), durations: new Map([["v2", 600]]), media: new Map([["interview", 1800]]),
    });
    const [cut, rejection] = requestStats(data);
    expect(cut).toMatchObject({ task: "req", kind: "first cut", state: "done", effort: "high", firstResultMs: 45_000, firstCallMs: 300_000,
      doneMs: 24 * 3600_000, activeMs: 900_000, tokens: 1_500_000, checkTokens: 100_000, sourceMinutes: 30 });
    expect(rejection).toMatchObject({ task: "rej", kind: "rejection" });
    const text = report([data], [], [], [cut!, rejection!]);
    expect(text).toContain("Scarlet in use · 1 project · 2 requests");
    expect(text).toMatch(/First cut\s+1\s+0:45\s+24:00:00\s+15:00\s+1\.6M\s+53K/);
  });

  it("counts the checks a hand-off started with those the request started itself", () => {
    const helper = (id: string, kind: string, checksTaskId: string) => task(id, { kind, context: { checksTaskId } });
    const data = project([], [task("req"), helper("heard", "listen_check", "req"), helper("broll", "hand_off", "req"),
      helper("heard2", "listen_check", "broll"), helper("drawn", "image_generate", "broll"), task("other"), helper("heard3", "listen_check", "other")],
      { tokens: new Map([["req", 1_000_000], ["heard", 20_000], ["broll", 300_000], ["heard2", 50_000], ["drawn", 70_000], ["other", 9_000], ["heard3", 1_000]]) });
    expect(requestStats(data).map(r => [r.task, r.tokens, r.checkTokens])).toEqual([["req", 1_000_000, 440_000], ["other", 9_000, 1_000]]);
  });
});

describe("the saved history", () => {
  const decision = (project: string, id: string) => ({ id, project, thread: "t", kind: "edit" as const, flagged: true, outcome: "kept" as const, at: at(17) });
  it("keeps what it saved about a deleted project, and reads a project still in the library afresh", () => {
    const saved = { projects: [{ id: "old", name: "Deleted" }, { id: "live", name: "Interview" }],
      decisions: [decision("old", "old/a"), decision("live", "live/undone")], revisions: [], requests: [] };
    const now = { projects: [{ id: "live", name: "Interview" }], decisions: [decision("live", "live/b")], revisions: [], requests: [] };
    expect(merge(saved, now)).toEqual({ projects: [{ id: "old", name: "Deleted" }, { id: "live", name: "Interview" }],
      decisions: [decision("old", "old/a"), decision("live", "live/b")], revisions: [], requests: [] });
    expect(merge(undefined, now)).toEqual(now);
  });

  it("keeps what it saved about a project after a copy of the library was taken, and takes a copy that is later", () => {
    const first = decision("garden", "garden/a"), later = { ...decision("garden", "garden/b"), at: at(20) };
    const history = (...decisions: History["decisions"]): History =>
      ({ projects: [...new Set(decisions.map(d => d.project))].map(id => ({ id, name: id })), decisions, revisions: [], requests: [] });
    const saved = history(first, later), copy = history(first, decision("older", "older/a"));
    const ids = (h: History) => h.decisions.map(d => d.id).sort();
    // The project was worked on after the copy, then deleted: only the saved history has the rest of it.
    expect(ids(merge(saved, copy, true))).toEqual(["garden/a", "garden/b", "older/a"]);
    expect(ids(merge(copy, saved, true))).toEqual(["garden/a", "garden/b", "older/a"]);
    // With nothing newer in either, the one where the editor has decided more is the later.
    const waiting = history({ ...first, outcome: "waiting" });
    expect(merge(history(first), waiting, true)).toEqual(history(first));
    expect(merge(waiting, history(first), true)).toEqual(history(first));
    // The editor's own library is always the later one: an edit since undone leaves the figures.
    expect(ids(merge(saved, history(first)))).toEqual(["garden/a"]);
  });

  describe("as the command reads it", () => {
    const made: string[] = [];
    afterEach(() => { vi.unstubAllEnvs(); for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

    /** What the command prints for these arguments. */
    async function command(...args: string[]): Promise<string> {
      const argv = process.argv, printed: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation(line => { printed.push(String(line)); });
      try {
        vi.resetModules();
        process.argv = [argv[0]!, fileURLToPath(new URL("../src/inUse.ts", import.meta.url)), ...args];
        await import("../src/inUse.ts");
      } finally { process.argv = argv; log.mockRestore(); }
      return printed.join("\n");
    }

    it("reports another library on its own, with nothing saved from the editor's", async () => {
      const dir = mkdtempSync(join(tmpdir(), "in-use-"));
      made.push(dir);
      vi.stubEnv("SCARLET_EVAL_DATA", dir);
      const saved: History = { projects: [{ id: "prj", name: "Interview" }], decisions: [decision("prj", "prj/a")], revisions: [],
        requests: [{ project: "prj", task: "req", kind: "edit", at: at(17), state: "done", activeMs: 1, tokens: 1, checkTokens: 0 }] };
      writeJson(historyPath(), saved);
      const other = join(dir, "scarlet.db"), db = new DatabaseSync(other);
      db.exec("create table projects (id text, name text, head text, settings text, created_at text, deleted_at text)");
      db.exec("create table timeline_versions (project_id text, version text, json text)");
      db.close();
      expect(JSON.parse(await command("--db", other, "--json"))).toMatchObject({ decisions: [], requests: [] });
      expect(await command("--db", other)).toContain("0 projects · 0 requests");
    });
  });
});
