import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { skillLeftToRead, skillReadBefore } from "@scarlet/shared";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { assistantSkills, createSkill, skillEdits, skillHistory, taskSkillContext, taskSkills, unreadGuides, updateSkill } from "./skills.js";
import { createTask, saveTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";

const cleanups: Array<() => Promise<void>> = [];
const editor = { id: "usr_1", name: "Editor" } as Parameters<typeof updateSkill>[1];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-skills-query-trim-"));
  const workspace: ScarletApp = createApp({ dataDir: join(dir, "library"), skillsSeedDir: join(dir, "empty"), env: {}, log: () => {} });
  cleanups.push(async () => {
    await workspace.ctx.close();
    await rm(dir, { recursive: true, force: true });
  });
  return workspace;
}

type SqlCall = { sql: string; params: unknown[]; rows?: number };

function traceSql(ctx: Ctx) {
  const calls: SqlCall[] = [];
  const original = ctx.db.prepare.bind(ctx.db);
  const spy = vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = original(sql);
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "all") {
          return (...params: unknown[]) => {
            const result = target.all(...params);
            calls.push({ sql, params, rows: result.length });
            return result;
          };
        }
        if (prop === "get" || prop === "run" || prop === "iterate") {
          return (...params: unknown[]) => {
            calls.push({ sql, params });
            return (target[prop] as (...args: unknown[]) => unknown)(...params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  });
  return { calls, restore: () => spy.mockRestore() };
}

function makeSkill(ctx: Ctx, name: string, body: string, opts: { source?: string; enabled?: boolean; description?: string; header?: string } = {}) {
  const header = opts.header ? `${opts.header}\n` : "";
  const content = `---\nname: ${name}\ndescription: ${opts.description ?? name}\n${header}---\n\n${body}\n`;
  return createSkill(ctx, editor, { name, content, scope: "team", enabled: opts.enabled ?? true }, opts.source ? { source: opts.source } : {});
}

describe("skill query trimming", () => {
  it("drives skillsUsedInEdit through primary-key lookups without parsing task JSON and preserves parity", async () => {
    const { ctx } = await setup();
    const project = ctx.repos.projects.insert(createProject("Main"));
    const otherProject = ctx.repos.projects.insert(createProject("Other"));

    const sEdit = makeSkill(ctx, "s-edit", "Edit.");
    const sNote = makeSkill(ctx, "s-note", "Note.");
    const sRevise = makeSkill(ctx, "s-revise", "Revise.");
    const sFailed = makeSkill(ctx, "s-failed", "Failed.");
    const sShared = makeSkill(ctx, "s-shared", "Shared.");
    const sMixed = makeSkill(ctx, "s-mixed", "Mixed.");
    const sCurrent = makeSkill(ctx, "s-current", "Current.");
    const sQueued = makeSkill(ctx, "s-queued", "Queued.");
    const sCancelled = makeSkill(ctx, "s-cancelled", "Cancelled.");
    const sNonEdit = makeSkill(ctx, "s-non-edit", "Non-edit.");
    const sProposed = makeSkill(ctx, "s-proposed", "Proposed.");
    const sRejected = makeSkill(ctx, "s-rejected", "Rejected.");
    const sUndone = makeSkill(ctx, "s-undone", "Undone.");
    const sOtherBranch = makeSkill(ctx, "s-other-branch", "Other branch.");
    const sOtherProjChange = makeSkill(ctx, "s-other-proj-change", "Other project change.");
    const sOtherProjTask = makeSkill(ctx, "s-other-proj-task", "Other project task.");
    const sStrSkill = makeSkill(ctx, "s-str-skill", "String skillIds.");
    // Guard against numeric coercion (42 -> "42").
    ctx.repos.skills.put({ ...sMixed, id: "42", name: "s-numeric-id" });

    // Project with no head yet: returns no lineage skills and skips the tasks query.
    const current = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Follow up.", context: {}, createdBy: { type: "human", name: "Editor" } });
    const noHeadTrace = traceSql(ctx);
    expect(taskSkillContext(ctx, current).styleSkills).toEqual([]);
    expect(noHeadTrace.calls.some(c => c.sql.includes("FROM tasks"))).toBe(false);
    noHeadTrace.restore();

    const baseTl = emptyTimeline(project.id);
    const root = storeVersion(ctx, project.id, baseTl, { parent: null }).version;
    ctx.repos.projects.initializeHead(project.id, null, root);

    // Head with no applied changes: returns no lineage skills and skips the tasks query.
    const noChangesTrace = traceSql(ctx);
    expect(taskSkillContext(ctx, current).styleSkills).toEqual([]);
    expect(noChangesTrace.calls.some(c => c.sql.includes("FROM tasks"))).toBe(false);
    noChangesTrace.restore();

    let seq = 0;
    const at = () => new Date(Date.UTC(2026, 11, 25, 0, 0, ++seq)).toISOString();
    const insTask = ctx.db.prepare("INSERT INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at) VALUES (?, ?, ?, 'codex', ?, NULL, ?, ?)");
    const insChange = ctx.db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, ?, ?, ?)");

    const putTask = (id: string, opts: { projectId?: string; kind?: string; state?: string; skillIds?: unknown }) => {
      const pid = opts.projectId ?? project.id;
      const kind = opts.kind ?? "edit";
      const state = opts.state ?? "done";
      const ts = at();
      const context = opts.skillIds === undefined ? {} : { skillIds: opts.skillIds };
      // Include a non-schema field to guarantee Zod isn't invoked on raw malformed rows.
      const doc = { id, projectId: pid, kind, agent: "codex", state, hostId: null, instruction: "Work", context, createdBy: { type: "human", name: "Editor" }, createdAt: ts };
      insTask.run(id, pid, kind, state, JSON.stringify(doc), ts);
    };

    const putChange = (id: string, opts: { projectId?: string; state?: string; taskId?: unknown; revertsVersion?: string }) => {
      const pid = opts.projectId ?? project.id;
      const state = opts.state ?? "approved";
      const ts = at();
      const doc: Record<string, unknown> = { id, projectId: pid, state, createdAt: ts };
      if (opts.taskId !== undefined) doc.taskId = opts.taskId;
      if (opts.revertsVersion !== undefined) doc.revertsVersion = opts.revertsVersion;
      insChange.run(id, pid, state, JSON.stringify(doc), ts);
    };

    let head = root;
    const appendVersion = (changeId: string, parent = head, advance = true) => {
      const next = storeVersion(ctx, project.id, baseTl, { parent, changeId }).version;
      if (advance) head = next;
      return next;
    };

    // Bulk historical tasks/changes across multiple projects so ANALYZE reflects realistic table sizes.
    ctx.db.transaction(() => {
      for (let i = 0; i < 250; i++) {
        const pid = i % 5 === 0 ? otherProject.id : project.id;
        putTask(`tsk_bulk_${i}`, { projectId: pid, skillIds: [sShared.id] });
        putChange(`chg_bulk_${i}`, { projectId: pid, taskId: `tsk_bulk_${i}` });
      }
      // Included rows.
      putTask("tsk_edit", { kind: "edit", skillIds: [sEdit.id] });
      putChange("chg_edit", { taskId: "tsk_edit" });
      appendVersion("chg_edit");

      putTask("tsk_note", { kind: "note", skillIds: [sNote.id] });
      putChange("chg_note", { taskId: "tsk_note" });
      appendVersion("chg_note");

      putTask("tsk_revise", { kind: "revise", skillIds: [sRevise.id] });
      putChange("chg_revise", { taskId: "tsk_revise" });
      appendVersion("chg_revise");

      putTask("tsk_failed", { state: "failed", skillIds: [sFailed.id] });
      putChange("chg_failed", { taskId: "tsk_failed" });
      appendVersion("chg_failed");

      // Repeated identical skillIds arrays across several tasks (deduplicated by DISTINCT).
      for (let i = 0; i < 4; i++) {
        putTask(`tsk_dup_${i}`, { skillIds: [sShared.id] });
        putChange(`chg_dup_${i}`, { taskId: `tsk_dup_${i}` });
        appendVersion(`chg_dup_${i}`);
      }

      // Mixed array with invalid elements + valid id.
      putTask("tsk_mixed", { skillIds: ["", 42, null, true, sMixed.id] });
      putChange("chg_mixed", { taskId: "tsk_mixed" });
      appendVersion("chg_mixed");

      // Empty array, non-array, and missing skillIds.
      putTask("tsk_empty", { skillIds: [] });
      putChange("chg_empty", { taskId: "tsk_empty" });
      appendVersion("chg_empty");

      putTask("tsk_str", { skillIds: sStrSkill.id });
      putChange("chg_str", { taskId: "tsk_str" });
      appendVersion("chg_str");

      putTask("tsk_null_skills", { skillIds: null });
      putChange("chg_null_skills", { taskId: "tsk_null_skills" });
      appendVersion("chg_null_skills");

      putTask("tsk_obj_skills", { skillIds: { a: sStrSkill.id } });
      putChange("chg_obj_skills", { taskId: "tsk_obj_skills" });
      appendVersion("chg_obj_skills");

      putTask("tsk_missing_skills", {});
      putChange("chg_missing_skills", { taskId: "tsk_missing_skills" });
      appendVersion("chg_missing_skills");

      // NULL and missing taskId on approved changes.
      putChange("chg_null_task", { taskId: null });
      appendVersion("chg_null_task");
      putChange("chg_missing_task", {});
      appendVersion("chg_missing_task");

      // Excluded: current task itself (even when referenced by an approved lineage change).
      saveTask(ctx, { ...current, context: { skillIds: [sCurrent.id] } });
      putChange("chg_current", { taskId: current.id });
      appendVersion("chg_current");

      // Excluded: queued & cancelled tasks.
      putTask("tsk_queued", { state: "queued", skillIds: [sQueued.id] });
      putChange("chg_queued", { taskId: "tsk_queued" });
      appendVersion("chg_queued");

      putTask("tsk_cancelled", { state: "cancelled", skillIds: [sCancelled.id] });
      putChange("chg_cancelled", { taskId: "tsk_cancelled" });
      appendVersion("chg_cancelled");

      // Excluded: non-edit task kinds.
      putTask("tsk_skill_edit", { kind: "skill_edit", skillIds: [sNonEdit.id] });
      putChange("chg_skill_edit", { taskId: "tsk_skill_edit" });
      appendVersion("chg_skill_edit");

      // Excluded: proposed & rejected changes.
      putTask("tsk_proposed", { skillIds: [sProposed.id] });
      putChange("chg_proposed", { state: "proposed", taskId: "tsk_proposed" });
      appendVersion("chg_proposed");

      putTask("tsk_rejected", { skillIds: [sRejected.id] });
      putChange("chg_rejected", { state: "rejected", taskId: "tsk_rejected" });
      appendVersion("chg_rejected");

      // Excluded: undone change (reverted by a later version on the lineage).
      putTask("tsk_undone", { skillIds: [sUndone.id] });
      putChange("chg_undone", { taskId: "tsk_undone" });
      const undoneVersion = appendVersion("chg_undone");
      putChange("chg_revert", { taskId: null, revertsVersion: undoneVersion });
      appendVersion("chg_revert");

      // Excluded: other-branch change (forks off root, not on head's lineage).
      putTask("tsk_branch", { skillIds: [sOtherBranch.id] });
      putChange("chg_branch", { taskId: "tsk_branch" });
      appendVersion("chg_branch", root, false);

      // Excluded: change owned by another project.
      putTask("tsk_other_proj_chg", { projectId: project.id, skillIds: [sOtherProjChange.id] });
      putChange("chg_other_proj", { projectId: otherProject.id, taskId: "tsk_other_proj_chg" });
      appendVersion("chg_other_proj");

      // Excluded: task owned by another project.
      putTask("tsk_other_proj", { projectId: otherProject.id, skillIds: [sOtherProjTask.id] });
      putChange("chg_other_proj_task", { projectId: project.id, taskId: "tsk_other_proj" });
      appendVersion("chg_other_proj_task");
    })();

    ctx.repos.projects.initializeHead(project.id, root, head);

    const trace = traceSql(ctx);
    const parseSpy = vi.spyOn(ctx.repos.tasks, "parse");
    // Include a synthetic empty-id skill in memory to verify "" in skillIds is never added to the returned Set.
    const realSkillsSelect = ctx.repos.skills.select.bind(ctx.repos.skills);
    const skillsSpy = vi.spyOn(ctx.repos.skills, "select").mockImplementation((...args) => [
      { ...sMixed, id: "", name: "s-empty-id" },
      ...realSkillsSelect(...args),
    ]);
    // Pass `current` with empty context.skillIds so taskSkillContext calls skillsUsedInEdit while keeping task.id === current.id.
    const result = taskSkillContext(ctx, current);
    const parseCalls = parseSpy.mock.calls.length;
    skillsSpy.mockRestore();
    trace.restore();
    parseSpy.mockRestore();

    expect(result.styleSkills.map(s => s.id).sort()).toEqual(
      [sEdit.id, sNote.id, sRevise.id, sFailed.id, sShared.id, sMixed.id].sort(),
    );
    expect(parseCalls).toBe(0);

    const taskQuery = trace.calls.find(c => c.sql.includes("FROM tasks"));
    expect(taskQuery).toBeDefined();
    expect(taskQuery!.sql).toContain("SELECT DISTINCT json_extract(json, '$.context.skillIds') AS skillIds");
    expect(taskQuery!.sql).not.toContain("INDEXED BY");
    expect(taskQuery!.sql).not.toContain("ORDER BY");
    // 4 duplicate [sShared.id] rows collapse to 1: edit, note, revise, failed, shared, mixed, empty = 7 distinct arrays.
    expect(taskQuery!.rows).toBe(7);

    const assertPkPlan = () => {
      const plan = (ctx.db.prepare(`EXPLAIN QUERY PLAN ${taskQuery!.sql}`).all(...taskQuery!.params) as Array<{ detail: string }>)
        .map(row => row.detail)
        .join("; ");
      expect(plan).toContain("SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 (id=?)");
      expect(plan).toContain("SEARCH changes USING INDEX sqlite_autoindex_changes_1 (id=?)");
      expect(plan).not.toContain("tasks_project_state");
      expect(plan).not.toContain("changes_project");
      expect(plan).not.toContain("changes_by_task");
      expect(plan).not.toContain("changes_state");
      expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    };

    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    assertPkPlan();

    ctx.db.exec("ANALYZE");
    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
    assertPkPlan();
    // Same output after ANALYZE.
    expect(taskSkillContext(ctx, current).styleSkills.map(s => s.id).sort()).toEqual(
      [sEdit.id, sNote.id, sRevise.id, sFailed.id, sShared.id, sMixed.id].sort(),
    );
  });

  it("reads the skills table once in unreadGuides and matches described, read-before, and quick-action filtering", async () => {
    const { ctx } = await setup();
    const project = ctx.repos.projects.insert(createProject("Show"));

    const coveredBase = makeSkill(ctx, "base-pass", "Run base pass.", { header: "read-before: tool_one" });
    makeSkill(ctx, "duplicate-pass", "Also one.", { header: "read-before: tool_one" });
    const partial = makeSkill(ctx, "partial-pass", "One and two.", { header: "read-before: tool_one, tool_two" });
    const onReq = makeSkill(ctx, "optional-pass", "Three when asked.", { header: "read-before: tool_three" });
    const workflow = makeSkill(ctx, "my-workflow", "Do /base-pass. When asked, /optional-pass.", { header: "on-request: optional-pass" });
    makeSkill(ctx, "disabled-pass", "Off.", { enabled: false, header: "read-before: tool_four" });
    makeSkill(ctx, "quick-pass", "Quick.", { source: "quick-action:qa_1", header: "read-before: tool_five" });
    const stock = makeSkill(ctx, "stock-pass", "Stock.", { source: "bundled", header: "read-before: tool_six" });
    makeSkill(ctx, "no-trigger", "No read-before.");
    expect(coveredBase.id).toBeTruthy();

    const task = createTask(ctx, {
      projectId: project.id, kind: "edit", agent: "codex", instruction: "/my-workflow",
      context: { skillIds: [workflow.id] }, createdBy: { type: "human", name: "Editor" },
    });

    const trace = traceSql(ctx);
    const selectSpy = vi.spyOn(ctx.repos.skills, "select");
    const guides = unreadGuides(ctx, task);
    const selectCalls = selectSpy.mock.calls.length;
    trace.restore();
    selectSpy.mockRestore();

    expect(trace.calls.filter(c => c.sql.includes("FROM skills"))).toHaveLength(1);
    expect(selectCalls).toBe(1);

    // Baseline computation with two independent reads.
    const full = taskSkills(ctx, task).filter(skill => !skillLeftToRead(skill));
    const carried = new Set(full.map(skill => skill.id));
    const covered = new Set(full.flatMap(skillReadBefore));
    const expected = assistantSkills(ctx.repos.skills.select("1=1", [], "name ASC"), undefined, false)
      .filter(skill => !carried.has(skill.id) && !skill.source?.startsWith("quick-action:"))
      .map(skill => ({ id: skill.id, name: skill.name, before: skillReadBefore(skill) }))
      .filter(guide => guide.before.some(work => !covered.has(work)));

    expect(guides).toEqual(expected);
    expect(guides.map(g => g.id)).toEqual([onReq.id, partial.id, stock.id]);
  });

  it("reuses skillEdits in GET /skills/:skillId and skillHistory without mutating edits or breaking 2-arg callers", async () => {
    const app = await setup();
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("Demo"));

    const v1Text = "---\nname: pacing\ndescription: Keep it tight.\n---\n\nInitial.\n";
    const skill = createSkill(ctx, editor, { name: "pacing", content: v1Text, scope: "team" });
    const v1Time = ctx.repos.skillVersions.list(skill.id)[0]!.createdAt!;
    const afterV1 = new Date(Date.parse(v1Time) + 1000).toISOString();
    const v2Time = new Date(Date.parse(v1Time) + 2000).toISOString();

    const saveReq = saveTask(ctx, {
      ...createTask(ctx, { projectId: project.id, kind: "skill_edit", agent: "codex", instruction: "Tighten pauses", context: { skillId: skill.id }, createdBy: { type: "human", name: "Editor" } }),
      state: "done",
      resultSkillId: skill.id,
      createdAt: afterV1,
    });
    const unsavedReq = saveTask(ctx, {
      ...createTask(ctx, { projectId: project.id, kind: "skill_edit", agent: "codex", instruction: "Never saved", context: { skillId: skill.id }, createdBy: { type: "human", name: "Editor" } }),
      state: "done",
      createdAt: new Date(Date.parse(v1Time) + 1500).toISOString(),
    });
    expect(saveReq.id).not.toBe(unsavedReq.id);

    const v2Text = "---\nname: pacing\ndescription: Keep it tight.\n---\n\nTighter.\n";
    ctx.repos.skillVersions.append(skill.id, { version: 2, content: v2Text, author: { type: "agent", id: "codex", name: "codex" }, createdAt: v2Time });
    ctx.repos.skills.put({ ...skill, content: v2Text, version: 2, updatedAt: v2Time });

    const edits = skillEdits(ctx, skill.id);
    const snapshot = structuredClone(edits);
    Object.freeze(edits);

    const twoArg = skillHistory(ctx, skill.id);

    const threeArgTrace = traceSql(ctx);
    const threeArg = skillHistory(ctx, skill.id, edits);
    threeArgTrace.restore();

    expect(threeArgTrace.calls.filter(c => c.sql.includes("FROM tasks"))).toHaveLength(0);
    expect(threeArg).toEqual(twoArg);
    expect(threeArg.map(v => ({ version: v.version, note: v.note, from: v.from }))).toEqual([
      { version: 1, note: "First version", from: undefined },
      { version: 2, note: "Tighten pauses", from: "request" },
    ]);
    expect(edits).toEqual(snapshot);

    // HTTP route issues only one tasks query for both versions and edits.
    const routeTrace = traceSql(ctx);
    const tasksSelectSpy = vi.spyOn(ctx.repos.tasks, "select");
    const res = await app.app.request(`/api/skills/${skill.id}`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}` },
    });
    const tasksSelectCalls = tasksSelectSpy.mock.calls.length;
    routeTrace.restore();
    tasksSelectSpy.mockRestore();

    expect(res.status).toBe(200);
    expect(routeTrace.calls.filter(c => c.sql.includes("FROM tasks"))).toHaveLength(1);
    expect(tasksSelectCalls).toBe(1);
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify({
      skill: ctx.repos.skills.get(skill.id),
      versions: twoArg,
      edits: snapshot,
    })));
  });
});
