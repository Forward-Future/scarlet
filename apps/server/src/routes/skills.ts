import { Hono, type Context } from "hono";
import { z } from "zod/v3";
import { AgentId, ApproveLearningRequest, ClarifyLearningRequest, EditSkillRequest, ReviseLearningRequest, SettleSkillConflictRequest, SkillTextEditRequest, SkillSlug, SuggestLearningRequest, TaskSkillDraft, UpdateSkillRequest, UpsertSkillRequest, keepEndings, savedLearningIds, skillEditTarget, skillTaskTarget, type Learning, type Skill } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { editSkillText, requireVersion } from "../services/skillTextEdits.js";
import { requestAttempt, requireActiveAttempt } from "../services/taskAttempt.js";
import { conflict, forbidden, notFound } from "../errors.js";
import { assistantSkills, taskSkills, createSkill, deleteSkill, latestSkillEdit, reviseSkillContent, skillEdits, settleConflict, skillHistory, updateSkill } from "../services/skills.js";
import { createTask, FINISHED_TASK, saveTask } from "../services/tasks.js";
import { approveLearning, clarifyLearning, declineLearning, openLearnings, requireApprovedLearningEdit, reviseLearning, suggestLearning } from "../services/learnings.js";
import { actorFor, agentName, logActivity, quote } from "../services/activity.js";
import { jsonBody, requireProjectHeader, requireScoped } from "./util.js";

export function skillRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireSkill = (skillId: string): Skill => requireScoped(ctx.repos.skills, "skill", skillId);

  r.get("/skills", (c) => {
    const projectId = c.req.query("projectId");
    const skills = ctx.repos.skills.select("1=1", [], "name ASC");
    const view = c.req.query("view");
    if (view === "prompt" || view === "assistant") {
      const taskId = c.req.query("taskId");
      const task = taskId ? ctx.repos.tasks.get(taskId) : null;
      if (taskId && (!task || task.projectId !== projectId)) throw notFound("task in this project");
      const shown = task && view === "prompt" ? taskSkills(ctx, task) : assistantSkills(skills, task?.context.skillIds, view === "prompt");
      // The other wording of a skill is the editor's to choose, never a run's to follow.
      return c.json({ skills: shown.map(({ conflicts: _, ...skill }) => skill) });
    }
    return c.json({ skills });
  });

  r.post("/skills", async (c) => {
    const body = await jsonBody(c, UpsertSkillRequest);
    return c.json({ skill: ctx.db.transaction(() => createSkill(ctx, c.var.user, body), "immediate")() }, 201);
  });

  r.get("/skills/:skillId", (c) => {
    const skill = requireSkill(c.req.param("skillId"));
    const edits = skillEdits(ctx, skill.id);
    return c.json({ skill, versions: skillHistory(ctx, skill.id, edits), edits });
  });

  r.put("/skills/:skillId", async (c) => {
    requireSkill(c.req.param("skillId"));
    const { baseVersion, ...body } = await jsonBody(c, UpdateSkillRequest);
    // Reread after the body arrives: an overlapping save would otherwise be overwritten and reuse its version number.
    const skill = ctx.db.transaction(() => {
      const current = requireSkill(c.req.param("skillId"));
      const content = body.content && keepEndings(current.content, body.content);
      // A save sent again after its answer was lost finds its own text there.
      if (content !== undefined && content !== current.content) requireVersion(current, baseVersion);
      return updateSkill(ctx, c.var.user, current, { ...body, content });
    }, "immediate")();
    return c.json({ skill });
  });

  r.patch("/skills/:skillId", async (c) => {
    const body = await jsonBody(c, SkillTextEditRequest);
    // Match and save within the same write transaction, including when no base version was supplied.
    const skill = ctx.db.transaction(() => {
      const current = requireSkill(c.req.param("skillId"));
      const content = editSkillText(current, body);
      return content === current.content ? current : updateSkill(ctx, c.var.user, current, { content });
    }, "immediate")();
    return c.json({ skill });
  });

  r.post("/skills/:skillId/conflict", async (c) => {
    const body = await jsonBody(c, SettleSkillConflictRequest);
    return c.json({ skill: ctx.db.transaction(() => settleConflict(ctx, c.var.user, requireSkill(c.req.param("skillId")), body), "immediate")() });
  });

  r.delete("/skills/:skillId", (c) => {
    // The activity entry and the rows go together, so a failed removal doesn't log a deletion.
    ctx.db.transaction(() => deleteSkill(ctx, requireSkill(c.req.param("skillId")), c.var.user), "immediate")();
    return c.json({});
  });

  // The editor describes a change and an agent rewrites the skill. Agent runs belong to a project, so this one
  // borrows the project worked on last. It reads and changes nothing there, and stays out of its conversation and queue.
  r.post("/skills/:skillId/edit", async (c) => {
    const body = await jsonBody(c, EditSkillRequest);
    const user = c.var.user;
    const task = ctx.db.transaction(() => {
      const skill = requireSkill(c.req.param("skillId"));
      const running = latestSkillEdit(ctx, skill.id);
      if (running && !FINISHED_TASK.has(running.state)) throw conflict("skill_edit_running", "Scarlet is already revising this skill");
      const home = ctx.db.prepare("SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1").get() as { id: string } | undefined;
      if (!home) throw conflict("no_project", "Create a project first. Scarlet runs its requests from one.");
      const task = createTask(ctx, {
        projectId: home.id,
        kind: "skill_edit",
        agent: body.agent ?? ctx.settings().defaultAgent,
        model: body.model,
        effort: body.effort,
        fast: body.fast,
        serviceTier: body.serviceTier,
        instruction: body.prompt,
        context: { skillId: skill.id },
        createdBy: actorFor(user),
      });
      logActivity(ctx, { projectId: null, actor: actorFor(user), type: "skill.edit_requested",
        summary: `${user.name} asked ${agentName(task.agent)} to change the skill ${quote(skill.name)}: ${quote(body.prompt, 120)}`, data: { skillId: skill.id, taskId: task.id } });
      return task;
    }, "immediate")();
    return c.json({ task }, 201);
  });

  const editTarget = { skillId: z.string(), hostId: z.string() };
  function requireEdit(c: Context<AppEnv>, body: { skillId: string; hostId: string }) {
    const projectId = c.req.param("id")!;
    const task = ctx.repos.tasks.get(c.req.param("taskId")!);
    if (!task || task.projectId !== projectId) throw notFound("skill task");
    const target = skillEditTarget(task, projectId);
    if (!target || task.createdBy.id !== c.var.user.id || target.skillId !== body.skillId || target.hostId !== body.hostId) {
      throw forbidden("This task is not authorized to change this skill");
    }
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
    return { task, skill: requireSkill(target.skillId) };
  }

  r.post("/projects/:id/tasks/:taskId/learning-question", async (c) => {
    const body = await jsonBody(c, ClarifyLearningRequest.extend(editTarget).strict());
    const learning = ctx.db.transaction(() => {
      const { task, skill } = requireEdit(c, body);
      return clarifyLearning(ctx, task, skill, body);
    }, "immediate")();
    return c.json({ learning });
  });

  r.post("/projects/:id/tasks/:taskId/skill-edit", async (c) => {
    const body = await jsonBody(c, TaskSkillDraft.extend(editTarget).strict());
    const projectId = c.req.param("id");
    const skill = ctx.db.transaction(() => {
      const { task, skill } = requireEdit(c, body);
      // The model supplies prose. Scarlet owns the name, the rest of the header and the version history.
      const content = keepEndings(skill.content, reviseSkillContent(skill, body));
      // A lost response may be sent again.
      if (task.resultSkillId && skill.content === content) return skill;
      let carried: string[] | undefined;
      const rules = savedLearningIds(task);
      if (rules.length) {
        if (task.resultSkillId) throw conflict("learning_already_saved", "This task has already saved the approved rule.");
        const approved = rules.map(id => requireLearning(projectId, id)).filter(l => l.state === "saving" && !l.clarification && l.skillId === skill.id);
        if (!approved.length) throw conflict("learning_settled", "This rule is no longer approved for this skill.");
        const saving = requireApprovedLearningEdit(skill, body, approved);
        // A save of several rules says which it carried. The rest go back to the editor when it ends.
        if (rules.length > 1) carried = saving.map(l => l.id);
      }
      const saved = updateSkill(ctx, c.var.user, skill, { description: body.description, content },
        { author: { type: "agent", id: task.agent, name: task.agent, model: task.model } });
      saveTask(ctx, { ...task, resultSkillId: saved.id, ...(carried && { resultLearningIds: carried }) });
      return saved;
    }, "immediate")();
    return c.json({ skill });
  });

  // Learnings: rules an agent picked up from the editor's requests. Nothing changes until the editor approves one.
  function requireLearning(projectId: string, learningId: string): Learning {
    requireProjectHeader(ctx, projectId);
    return requireScoped(ctx.repos.learnings, "learning", learningId, projectId);
  }

  r.get("/projects/:id/learnings", (c) => {
    const projectId = c.req.param("id");
    requireProjectHeader(ctx, projectId);
    return c.json({ learnings: openLearnings(ctx, projectId) });
  });

  r.post("/projects/:id/tasks/:taskId/learnings", async (c) => {
    const body = await jsonBody(c, SuggestLearningRequest);
    const projectId = c.req.param("id");
    requireProjectHeader(ctx, projectId);
    const result = ctx.db.transaction(() => {
      const task = ctx.repos.tasks.get(c.req.param("taskId"));
      if (!task || task.projectId !== projectId) throw notFound("task in this project");
      requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
      const { learning, skill, ...reported } = suggestLearning(ctx, task, body);
      return { learning, skill: { id: skill.id, name: skill.name }, ...reported };
    }, "immediate")();
    return c.json(result, 201);
  });

  r.patch("/projects/:id/learnings/:learningId", async (c) => {
    const body = await jsonBody(c, ReviseLearningRequest);
    const learning = ctx.db.transaction(() =>
      reviseLearning(ctx, requireLearning(c.req.param("id"), c.req.param("learningId")), c.var.user, body), "immediate")();
    return c.json({ learning });
  });

  r.post("/projects/:id/learnings/:learningId/approve", async (c) => {
    const body = await jsonBody(c, ApproveLearningRequest);
    const learning = ctx.db.transaction(() =>
      approveLearning(ctx, requireLearning(c.req.param("id"), c.req.param("learningId")), c.var.user, body), "immediate")();
    return c.json({ learning });
  });

  r.post("/projects/:id/learnings/:learningId/decline", (c) => {
    const learning = ctx.db.transaction(() =>
      declineLearning(ctx, requireLearning(c.req.param("id"), c.req.param("learningId")), c.var.user), "immediate")();
    return c.json({ learning });
  });

  r.post("/skills/from-change", async (c) => {
    const body = await jsonBody(c, z.object({ changeId: z.string(), name: SkillSlug, agent: AgentId.optional() }));
    const change = ctx.repos.changes.get(body.changeId);
    if (!change) throw notFound(`change ${body.changeId}`);
    requireProjectHeader(ctx, change.projectId);
    if (change.state !== "approved") throw conflict("change_not_approved", "Choose an approved change to learn from");
    if (ctx.repos.skills.select("name = ?", [body.name]).length) throw conflict("skill_exists", "A skill with that name already exists");
    const user = c.var.user;
    const approvedVersion = change.appliedVersion ?? change.toVersion;
    const task = createTask(ctx, {
      projectId: change.projectId,
      kind: "skill_from_change",
      agent: body.agent ?? ctx.settings().defaultAgent,
      instruction: `Write the skill "${body.name}" from change ${change.id}, approved at version ${approvedVersion}: the editorial choices its approved edits made, said so they can be repeated on other projects. Only the edits the editor approved count.`,
      context: { changeId: change.id, version: approvedVersion, skillName: body.name },
      createdBy: actorFor(user),
    });
    return c.json({ task }, 201);
  });

  r.post("/projects/:id/tasks/:taskId/skill", async (c) => {
    const body = await jsonBody(c, TaskSkillDraft.extend({ changeId: z.string(), hostId: z.string() }).strict());
    const projectId = c.req.param("id");
    const skill = ctx.db.transaction(() => {
      requireProjectHeader(ctx, projectId);
      const task = ctx.repos.tasks.get(c.req.param("taskId"));
      if (!task || task.projectId !== projectId) throw notFound("skill task");
      const target = skillTaskTarget(task, projectId);
      if (!target || task.createdBy.id !== c.var.user.id || target.changeId !== body.changeId || target.hostId !== body.hostId) {
        throw forbidden("This task is not authorized to save this skill");
      }
      requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
      const change = ctx.repos.changes.get(target.changeId);
      if (change?.projectId !== projectId || change.state !== "approved" || (change.appliedVersion ?? change.toVersion) !== task.context.version) {
        throw conflict("change_not_approved", "The original change is no longer approved at the requested version");
      }
      // The model supplies prose. Scarlet owns the frontmatter, destination and provenance.
      const content = `---\nname: ${target.name}\ndescription: ${JSON.stringify(body.description)}\n---\n\n${body.instructions}\n`;
      if (task.resultSkillId) {
        const existing = ctx.repos.skills.get(task.resultSkillId);
        if (existing?.content === content && existing.name === target.name && existing.scope === "team") return existing;
        throw conflict("skill_already_saved", "This task has already saved its skill");
      }
      const result = createSkill(ctx, c.var.user, { name: target.name, description: body.description, content, scope: "team" }, { source: `change:${change.id}` });
      saveTask(ctx, { ...task, resultSkillId: result.id });
      return result;
    }, "immediate")();
    return c.json({ skill }, 201);
  });

  return r;
}
