import { z } from "zod/v3";
import { startDecisionCheck } from "../services/learnings.js";
import { adjustAppliedCut, adjustAppliedEdit, checkoutVersion, recordHistoryEdit, rejectEdits } from "../services/cutHistory.js";
import { Hono } from "hono";
import { CaptionExportError, hasInitialTimeline, captionExportHttpStatus, captionExportRange, clipById, describeDiff, diffTimelines, handoffFileNames, ProjectSettings, timelineDuration, toCaptions, toOtio, usedMedia } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import { PEER_HEADER, peerFileName } from "../devices/origin.js";
import type { Ctx } from "../context.js";
import { requestAttempt, requireDecisionAttempt, requireProjectEditAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { refuseHeadlessPath } from "../headless.js";
import { branchForAttempt, createVersionBranch, ensureBranchHead, listBranches, moveBranchHistory, publishBranches, resolveBranchHeader, resolveBranchSettings, saveBranchSettings } from "../services/branches.js";
import { ensureProjectHead, resolveTimeline } from "../services/timeline.js";
import { jsonBody, optionalNumberParam, requireProject, requireProjectHeader } from "./util.js";
import { actorFor, logActivity } from "../services/activity.js";
import { applyChoicesWhenDone } from "../services/changes.js";
import { PROJECT_EDIT_KINDS } from "../services/tasks.js";
import { buildHandoff, HandoffRequest } from "../services/handoff.js";
import { keepGraphicsReady, warmProjectGraphics } from "../services/graphicArchive.js";
import { recordExportFinished } from "../telemetry/events.js";

export function timelineRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.get("/projects/:id/timeline", (c) => {
    const id = c.req.param("id");
    const version = c.req.query("version");
    const branch = branchForAttempt(ctx, id, requestAttempt(c.req.raw));
    const project = resolveBranchHeader(ctx, id, branch);
    const named = version && version !== "head";
    const wanted = named ? version : project.head;
    const timeline = wanted ? ctx.repos.versions.timelineJson(id, wanted) : null;
    if (timeline !== null) return c.body(`{"timeline":${timeline}}`, 200, { "Content-Type": "application/json" });
    if (named) throw notFound(`version ${version}`);
    return c.json({ timeline: resolveTimeline(ctx, ensureBranchHead(ctx, id, branch)) });
  });

  r.get("/projects/:id/versions", (c) => {
    const id = c.req.param("id");
    const requestedBranch = c.req.query("branch") || undefined;
    const project = resolveBranchHeader(ctx, id, requestedBranch ?? branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    return c.json({ versions: ctx.repos.versions.summaries(project.id, project.head) });
  });

  r.get("/projects/:id/branches", c => {
    const include = new Set((c.req.query("include") ?? "").split(",").map(s => s.trim()).filter(Boolean));
    return c.json({
      branches: listBranches(ctx, c.req.param("id"), {
        duration: include.has("duration"),
        status: include.has("status"),
      }),
    });
  });

  r.post("/projects/:id/branches", async c => {
    const body = await jsonBody(c, z.object({
      name: z.string().trim().min(1).max(80),
      // A version to start the new one from; null starts it from the version open now.
      from: z.string().nullable().optional(),
      // Null for a project with no saved edit yet: its first version is the footage that loaded in it.
      expectedHead: z.string().nullable().optional(),
      expectedBranch: z.string().optional(),
      settings: ProjectSettings.partial().optional(),
      switch: z.boolean().optional(),
      task: z.object({
        instruction: z.string().trim().min(1).max(16000),
        message: z.string().trim().min(1).max(400).optional(),
        skills: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
      }).optional(),
    }));
    if (body.switch === false) {
      const id = c.req.param("id");
      const attempt = requestAttempt(c.req.raw);
      return c.json(ctx.db.transaction(() => {
        const parentTask = requireProjectLocalPauseTarget(ctx, attempt, id);
        return createVersionBranch(ctx, c.var.user, id, {
          name: body.name,
          from: body.from ?? undefined,
          settings: body.settings,
          task: body.task,
        }, parentTask);
      }, "immediate")(), 201);
    }
    if (body.expectedHead === undefined || !body.expectedBranch) {
      throw badRequest("invalid_body", "expectedHead and expectedBranch are required when switching mixes.");
    }
    return c.json(ctx.db.transaction(() => {
      const before = requireProjectHeader(ctx, c.req.param("id"));
      const project = ensureProjectHead(ctx, before.id);
      const { head } = project;
      const sameHead = head === body.expectedHead || (body.expectedHead === null && hasInitialTimeline(before));
      if (!sameHead || project.branch !== body.expectedBranch) throw conflict("cut_changed", "The edit changed. Check history and try again.");
      const from = body.from === null ? head : body.from;
      ctx.db.prepare("UPDATE cut_branches SET settings = coalesce(settings, ?) WHERE project_id = ? AND name = ?")
        .run(JSON.stringify(project.settings), project.id, project.branch);
      if (from) {
        if (!ctx.repos.versions.exists(project.id, from)) throw notFound("version");
        const exists = ctx.db.prepare("SELECT 1 FROM cut_branches WHERE project_id = ? AND lower(name) = lower(?)")
          .get(project.id, body.name);
        if (exists) throw conflict("branch_exists", "A mix with this name already exists.");
        moveBranchHistory(ctx, project.id, body.name);
        const createdSettings = resolveBranchSettings(project.settings, body.settings);
        if (!ctx.db.prepare("INSERT INTO cut_branches (project_id, name, head, settings) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
          .run(project.id, body.name, from, JSON.stringify(createdSettings)).changes)
          throw conflict("branch_exists", "A mix with this name already exists.");
      }
      const ref = ctx.db.prepare("SELECT head, settings FROM cut_branches WHERE project_id = ? AND name = ?")
        .get(project.id, body.name) as { head: string; settings: string | null } | undefined;
      if (!ref) throw notFound("branch");
      const savedSettings = ref.settings ? ProjectSettings.parse(JSON.parse(ref.settings)) : project.settings;
      const nextSettings = !from && body.settings ? resolveBranchSettings(savedSettings, body.settings) : savedSettings;
      if (!from && body.settings) {
        ctx.db.prepare("UPDATE cut_branches SET settings = ? WHERE project_id = ? AND name = ?")
          .run(JSON.stringify(nextSettings), project.id, body.name);
      }
      const settingsChanged = JSON.stringify(nextSettings) !== JSON.stringify(project.settings);
      ctx.db.prepare(
        "UPDATE projects SET branch = ?, head = ?, settings = ?, format_set = CASE WHEN ? THEN 1 ELSE format_set END, updated_at = ? WHERE id = ?",
      ).run(body.name, ref.head, JSON.stringify(nextSettings), Number(Boolean(body.settings) || settingsChanged), now(), project.id);
      // A pass that finished on this branch while another was open can now honor its pending approval.
      const waiting = ctx.repos.changes.select(`project_id = ? AND state = 'ready' AND json_extract(json, '$.applyWhenDone') IS NOT NULL
        AND json_extract(json, '$.taskId') IN (SELECT id FROM tasks WHERE project_id = ? AND json_extract(json, '$.context.branch') = ?)`,
        [project.id, project.id, body.name]);
      for (const change of waiting) applyChoicesWhenDone(ctx, change);
      const updated = ctx.repos.projects.get(project.id)!;
      ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
      publishBranches(ctx, project.id);
      logActivity(ctx, { projectId: project.id, actor: actorFor(c.var.user), type: "version.branch",
        summary: `${from ? "Created" : "Switched to"} branch “${body.name}”`,
        data: { branch: body.name, version: ref.head, fromBranch: project.branch, fromVersion: head,
          ...(from && { createdFrom: from }), ...(settingsChanged && { settings: nextSettings }) } });
      return { project: updated };
    }, "immediate")());
  });

  function activeTaskOnBranch(projectId: string, branchName: string): boolean {
    return Boolean(ctx.db.prepare(
      `SELECT 1 FROM tasks WHERE project_id = ? AND state IN ('claimed', 'running')
       AND json_extract(json, '$.kind') != 'transcribe'
       AND (json_extract(json, '$.context.branch') = ? OR (? = 'main' AND json_extract(json, '$.context.branch') IS NULL))
       LIMIT 1`,
    ).get(projectId, branchName, branchName));
  }

  /**
   * What a version can't be deleted under, in the editor's words: a request still waiting its turn or for the editor's
   * answer, and an edit still waiting on the editor, such as a pass with calls open. Each goes into the version it was
   * made for, so with that gone it could never go in. A rename carries them along, so only a delete asks. Nothing is
   * running in any of them, so each says what holds the version and what frees it.
   */
  function waitingWorkOnBranch(projectId: string, branchName: string): string | undefined {
    const onBranch = `t.project_id = ?
       AND (json_extract(t.json, '$.context.branch') = ? OR (? = 'main' AND json_extract(t.json, '$.context.branch') IS NULL))`;
    const waits = (what: string) => Boolean(ctx.db.prepare(`SELECT 1 FROM tasks t WHERE ${onBranch} AND ${what} LIMIT 1`)
      .get(projectId, branchName, branchName));
    const request = (state: string) => `t.state = '${state}' AND json_extract(t.json, '$.kind') IN ${PROJECT_EDIT_KINDS}`;
    if (waits(request("queued"))) return "This mix has a request waiting its turn. Take it out of the queue first.";
    if (waits(`${request("done")} AND json_extract(t.json, '$.continueWhenReady') = 1 AND json_extract(t.json, '$.retryTaskId') IS NULL`))
      return "This mix has an edit waiting for transcripts. Stop waiting before deleting it.";
    if (waits(request("waiting_for_user"))) return "Scarlet is waiting on your answer for this mix. Answer or stop that edit first.";
    if (ctx.db.prepare(`SELECT 1 FROM changes WHERE project_id = ? AND state = 'ready'
      AND json_extract(json, '$.taskId') IS NULL AND coalesce(json_extract(json, '$.branch'), 'main') = ? LIMIT 1`).get(projectId, branchName))
      return "This mix has edits waiting on you. Keep or reject them first.";
    if (waits("EXISTS (SELECT 1 FROM changes c WHERE c.project_id = t.project_id AND c.state = 'ready' AND json_extract(c.json, '$.taskId') = t.id)")) {
      return "This mix has edits waiting on you. Keep or reject them first.";
    }
    return undefined;
  }

  r.patch("/projects/:id/branches/:name", async c => {
    const oldName = c.req.param("name");
    const body = await jsonBody(c, z.object({
      name: z.string().trim().min(1).max(80).optional(),
      settings: ProjectSettings.partial().optional(),
    }).refine(b => b.name !== undefined || b.settings !== undefined, "Provide name or settings."));
    return c.json(ctx.db.transaction(() => {
      const project = requireProjectHeader(ctx, c.req.param("id"));
      const existing = ctx.db.prepare("SELECT name, head, settings FROM cut_branches WHERE project_id = ? AND name = ?")
        .get(project.id, oldName) as { name: string; head: string | null; settings: string | null } | undefined;
      if (!existing) throw notFound("branch");
      const targetName = body.name ?? oldName;
      const renaming = targetName !== oldName;
      if (renaming) {
        if (activeTaskOnBranch(project.id, oldName)) {
          throw conflict("branch_busy", "Wait for Scarlet to finish editing this mix, or stop the edit first.");
        }
        const taken = ctx.db.prepare("SELECT 1 FROM cut_branches WHERE project_id = ? AND lower(name) = lower(?) AND name != ?")
          .get(project.id, targetName, oldName);
        if (taken) throw conflict("branch_exists", "A mix with this name already exists.");
        moveBranchHistory(ctx, project.id, targetName);
        moveBranchHistory(ctx, project.id, oldName, targetName);
        ctx.db.prepare("UPDATE cut_branches SET name = ? WHERE project_id = ? AND name = ?").run(targetName, project.id, oldName);
        if (project.branch === oldName) {
          ctx.db.prepare("UPDATE projects SET branch = ?, updated_at = ? WHERE id = ?").run(targetName, now(), project.id);
        }
      }
      let nextSettings: ProjectSettings | undefined;
      if (body.settings) {
        const savedSettings = existing.settings ? ProjectSettings.parse(JSON.parse(existing.settings)) : project.settings;
        nextSettings = saveBranchSettings(ctx, project.id, targetName, savedSettings, body.settings, project.branch === oldName);
      }
      if (!renaming && !body.settings) return { project: ctx.repos.projects.get(project.id)! };
      const updated = ctx.repos.projects.get(project.id)!;
      ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
      publishBranches(ctx, project.id);
      const summary = renaming && nextSettings
        ? `Renamed mix “${oldName}” to “${targetName}” and updated its settings`
        : renaming
          ? `Renamed mix “${oldName}” to “${targetName}”`
          : `Updated settings for mix “${targetName}”`;
      logActivity(ctx, { projectId: project.id, actor: actorFor(c.var.user), type: "version.branch",
        summary,
        data: {
          ...(renaming && { fromBranch: oldName }),
          branch: targetName,
          ...(nextSettings && { settings: nextSettings }),
        } });
      return { project: updated };
    }, "immediate")());
  });

  r.delete("/projects/:id/branches/:name", c => {
    const name = c.req.param("name");
    return c.json(ctx.db.transaction(() => {
      const project = requireProjectHeader(ctx, c.req.param("id"));
      const rows = ctx.db.prepare("SELECT name, head, settings, branch_id FROM cut_branches WHERE project_id = ? ORDER BY name")
        .all(project.id) as Array<{ name: string; head: string | null; settings: string | null; branch_id: string }>;
      const target = rows.find(row => row.name === name);
      if (!target) throw notFound("branch");
      // A different mix can take the old name while the confirmation is open on another computer.
      const expected = c.req.query("branchId");
      if (expected !== undefined && target.branch_id !== expected) {
        throw conflict("branch_changed", "That mix changed. Open the mix menu and try again.");
      }
      const remaining = rows.filter(row => row.name !== name);
      if (!remaining.length) throw badRequest("last_branch", "A project needs at least one mix.");
      if (activeTaskOnBranch(project.id, name)) {
        throw conflict("branch_busy", "Wait for Scarlet to finish editing this mix, or stop the edit first.");
      }
      const held = waitingWorkOnBranch(project.id, name);
      if (held) throw conflict("branch_busy", held);
      moveBranchHistory(ctx, project.id, name);
      ctx.db.prepare("DELETE FROM cut_branches WHERE project_id = ? AND name = ?").run(project.id, name);
      if (project.branch === name) {
        const fallback = remaining.find(row => row.name === "main") ?? remaining[0]!;
        const fallbackSettings = fallback.settings ? ProjectSettings.parse(JSON.parse(fallback.settings)) : project.settings;
        ctx.db.prepare("UPDATE projects SET branch = ?, head = ?, settings = ?, updated_at = ? WHERE id = ?")
          .run(fallback.name, fallback.head, JSON.stringify(fallbackSettings), now(), project.id);
      }
      const updated = ctx.repos.projects.get(project.id)!;
      ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
      publishBranches(ctx, project.id);
      logActivity(ctx, { projectId: project.id, actor: actorFor(c.var.user), type: "version.branch",
        summary: `Deleted mix “${name}”`,
        data: { deletedBranch: name, branch: updated.branch } });
      return { project: updated };
    }, "immediate")());
  });

  for (const action of ["restore", "revert"] as const) {
    r.post(`/projects/:id/versions/:v/${action}`, async c => {
      const body = await jsonBody(c, z.object({ expectedHead: z.string(), branch: z.string(), branchId: z.string().optional(), allowBackgroundBranch: z.boolean().optional() }));
      requireDecisionAttempt(ctx, requestAttempt(c.req.raw), c.req.param("id"));
      return c.json(recordHistoryEdit(ctx, c.var.user, c.req.param("id"), c.req.param("v"), action, body.expectedHead, body.branch, { allowBackgroundBranch: body.allowBackgroundBranch, branchId: body.branchId }));
    });
  }

  r.post("/projects/:id/rejected-edits", async c => {
    const range = z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }).refine(r => r.end >= r.start);
    // One Reject names every shot of a B-roll section, and they come out in one step: the same room as Keep.
    const body = await jsonBody(c, z.object({ expectedHead: z.string(), branch: z.string(), branchId: z.string().optional(), threadId: z.string(),
      edits: z.array(z.object({ changeId: z.string(), spot: z.number().int().nonnegative(), label: z.string().trim().min(1), range, revised: z.boolean().optional(), marker: z.boolean().optional(),
        at: z.number().nonnegative().optional(), before: z.object({ version: z.string(), removed: range.refine(r => r.end > r.start) }).optional() })).min(1).max(500) }));
    const rejected = rejectEdits(ctx, c.var.user, c.req.param("id"), body.threadId, body.edits, body.expectedHead, body.branch, { branchId: body.branchId });
    // The last Reject of what the request left the editor has its decisions read for a rule.
    startDecisionCheck(ctx, rejected.project.id, body.threadId);
    return c.json(rejected);
  });

  r.post("/projects/:id/adjusted-cut", async c => {
    const range = z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }).refine(r => r.end >= r.start);
    const body = await jsonBody(c, z.object({
      expectedHead: z.string(),
      branch: z.string(),
      branchId: z.string().optional(),
      threadId: z.string(),
      cut: z.object({
        changeId: z.string(),
        spot: z.number().int().nonnegative(),
        label: z.string().trim().min(1),
        range,
        at: z.number().nonnegative(),
        before: z.object({ version: z.string(), removed: range.refine(r => r.end > r.start) }),
      }),
      removed: range,
    }));
    const adjusted = adjustAppliedCut(ctx, c.var.user, c.req.param("id"), body.threadId, body.cut, body.removed, body.expectedHead, body.branch, { branchId: body.branchId });
    return c.json(adjusted);
  });

  r.post("/projects/:id/adjusted-edit", async c => {
    const range = z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }).refine(r => r.end >= r.start);
    const body = await jsonBody(c, z.object({
      expectedHead: z.string(),
      branch: z.string(),
      branchId: z.string().optional(),
      threadId: z.string(),
      edit: z.object({
        changeId: z.string(),
        spot: z.number().int().nonnegative(),
        label: z.string().trim().min(1),
        range: range.refine(r => r.end > r.start),
        kind: z.string().optional(),
      }),
      nextRange: range,
    }));
    const adjusted = adjustAppliedEdit(ctx, c.var.user, c.req.param("id"), body.threadId, body.edit, body.nextRange, body.expectedHead, body.branch, { branchId: body.branchId });
    return c.json(adjusted);
  });

  r.get("/projects/:id/versions/:a/diff/:b", (c) => {
    const id = c.req.param("id");
    const project = resolveBranchHeader(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const a = resolveTimeline(ctx, project, c.req.param("a"));
    const b = resolveTimeline(ctx, project, c.req.param("b"));
    const diff = diffTimelines(a, b, project.settings.fps);
    return c.json({ diff, description: describeDiff(diff, undefined, c.req.query("clipNames") === "id" ? clipById : undefined) });
  });

  r.post("/projects/:id/versions/:v/checkout", (c) =>
    c.json(checkoutVersion(ctx, c.var.user, c.req.param("id"), c.req.param("v"))),
  );

  r.get("/projects/:id/versions/:v/export.otio", async (c) => {
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), c.req.param("id"));
    const project = requireProject(ctx, c.req.param("id"));
    const timeline = resolveTimeline(ctx, project, c.req.param("v"));
    // On another computer the host's file URLs are private and cannot locate footage. Use
    // relative filenames there, keeping absolute references for exports on the host.
    const names = c.req.header(PEER_HEADER) === "1" && handoffFileNames(project.media.map(m => peerFileName(m.path)));
    if (!names) await warmProjectGraphics(ctx, project.id, usedMedia(project, timeline));
    const otio = names
      ? toOtio({ ...project, media: project.media.map((m, i) => ({ ...m, path: names[i]! })) }, timeline)
      : toOtio(project, timeline, { mediaRoot: ctx.paths.media(project.id) });
    recordExportFinished(ctx, "otio");
    logActivity(ctx, {
      projectId: project.id,
      actor: actorFor(c.var.user),
      type: "export.completed",
      summary: `${c.var.user.name} exported timeline (.otio)`,
      data: { format: "otio", version: timeline.version, duration: timelineDuration(timeline) },
    });
    const safeName = project.name.replace(/[^a-zA-Z0-9-_]+/g, "_");
    return new Response(JSON.stringify(otio, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="${safeName}-${timeline.version}.otio"`,
      },
    });
  });

  for (const format of ["srt", "vtt"] as const) {
    r.get(`/projects/:id/versions/:v/export.${format}`, (c) => {
      requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), c.req.param("id"));
      const project = requireProject(ctx, c.req.param("id"));
      const timeline = resolveTimeline(ctx, project, c.req.param("v"));
      const start = optionalNumberParam(c.req.query("start"), "start");
      const end = optionalNumberParam(c.req.query("end"), "end");
      // captionExportRange checks the range, so the engine and the demo refuse the same intervals the same way.
      const trackId = c.req.query("trackId") || undefined;
      let range: ReturnType<typeof captionExportRange>;
      let body: string;
      try {
        range = captionExportRange(start, end);
        body = toCaptions(timeline, format, { trackId, range });
      } catch (err) {
        if (!(err instanceof CaptionExportError)) throw err;
        throw new HttpError(captionExportHttpStatus(err.code), err.code, err.message);
      }
      recordExportFinished(ctx, format);
      logActivity(ctx, {
        projectId: project.id,
        actor: actorFor(c.var.user),
        type: "export.completed",
        summary: `${c.var.user.name} exported captions (.${format})`,
        data: { format, version: timeline.version, duration: timelineDuration(timeline), ...(range && { range }), ...(trackId && { trackId }) },
      });
      const safeName = project.name.replace(/[^a-zA-Z0-9-_]+/g, "_");
      const type = format === "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8";
      return new Response(body, {
        headers: {
          "Content-Type": type,
          "Content-Disposition": `attachment; filename="${safeName}-${timeline.version}.${format}"`,
        },
      });
    });
  }
  r.post("/projects/:id/versions/:v/handoff", async (c) => {
    refuseHeadlessPath(ctx);
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), c.req.param("id"));
    const body = await jsonBody(c, HandoffRequest);
    const project = requireProject(ctx, c.req.param("id"));
    const timeline = resolveTimeline(ctx, project, c.req.param("v"));
    keepGraphicsReady(ctx, project.id);
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    const result = await buildHandoff(ctx, project, timeline, body.folder, signal, body.includeProcessedAudio);
    recordExportFinished(ctx, "handoff");
    logActivity(ctx, {
      projectId: project.id,
      actor: actorFor(c.var.user),
      type: "export.completed",
      summary: `${c.var.user.name} exported a handoff folder`,
      data: { format: "folder", version: timeline.version, duration: timelineDuration(timeline) },
    });
    // Not c.json: a link needs where each file is, and tells the other computer a token instead (DeviceHandoffs.offer).
    return c.body(JSON.stringify(result), 200, { "Content-Type": "application/json" });
  });

  return r;
}
