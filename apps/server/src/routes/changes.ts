import { appliedReviewChange, CutAssessment, type Change } from "@scarlet/timeline";
import { Hono } from "hono";
import { z } from "zod/v3";
import { namedTimelineEdits, ApproveRequest, FlagEditRequest, KeepEditsRequest, UnkeepEditsRequest, CutChoicesRequest, ChangeState, DialogueCutsRequest, ProposeChangeRequest, ReviseRequest, StagedCutRevision } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { approveChange, refreshEmptyLeftOut, changeDiff, flagEdit, keepEdits, keptEdits, unkeepEdits, saveCutAssessments, saveCutChoices, prepareCutReview, scheduleSpotCheck, submitDialogueCuts, rejectChange, reopenChange, reviseChange, reviseStagedCut, withCallSources, withSpotCapability } from "../services/changes.js";
import { proposeChangeWithProjectionRefresh } from "../services/changes/propose.js";
import { jsonBody, requireProjectHeader, requireScoped, TIMELINE_JSON_BYTES } from "./util.js";
import { requestAttempt, requireProjectEditAttempt } from "../services/taskAttempt.js";
import { editorImportsSince } from "../services/importedFootage.js";
import { startDecisionCheck } from "../services/learnings.js";
import { requestOf, saveAsRequest } from "../services/taskModels.js";
import { branchForTask, branchHead } from "../services/branches.js";

export function changeRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireChange = (changeId: string, projectId?: string) => {
    const change = requireScoped(ctx.repos.changes, "change", changeId, projectId);
    // A project moved to another computer leaves its old copy in Trash. A window still open on it decides nothing there.
    requireProjectHeader(ctx, change.projectId);
    return change;
  };

  /**
   * The edit with the spots that can be approved on their own. When they can't be checked, the saved edit as it is.
   * `logged`: the check proposeChange schedules for a ready edit is this same one, and logs its failure.
   */
  const withSpots = (change: Change, logged = false) => withSpotCapability(ctx, change).catch(error => {
    if (!logged && !ctx.shutdown.aborted) ctx.log(`[review] Could not check spots for ${change.id}: ${error}`);
    return change;
  });

  r.post("/projects/:id/changes", async (c) => {
    const body = await jsonBody(c, ProposeChangeRequest, TIMELINE_JSON_BYTES);
    const attempt = requestAttempt(c.req.raw), projectId = c.req.param("id");
    const saver = body.taskId ?? attempt?.taskId;
    // A hand-off's save is its request's (Task models): the request owns the change, and the change says who made it.
    const result = await saveAsRequest(ctx, saver, owner => proposeChangeWithProjectionRefresh(ctx, c.var.user, projectId, { ...body, taskId: owner },
      AbortSignal.any([c.req.raw.signal, ctx.projectSignal(projectId)]), () => requireProjectEditAttempt(ctx, attempt, projectId, saver)));
    if (c.req.query("summary") === "true") {
      const viewed = appliedReviewChange(result.change);
      const { id, state, description, reason, fromVersion, toVersion, ranges, timelineEdits, reviewGroup, skipManualReview } = viewed;
      return c.json({ change: { id, state, description, reason, fromVersion, toVersion, ranges, timelineEdits, reviewGroup, skipManualReview }, duration: result.duration, diffDescription: result.diffDescription,
        ...(result.onWholeFrames && { onWholeFrames: result.onWholeFrames }), ...(result.notApplied && { notApplied: result.notApplied }) }, 201);
    }
    // The proposal is saved by now, so a failed check must not read as a failed proposal.
    return c.json({ ...result, change: await withSpots(result.change, result.change.state === "ready") }, 201);
  });

  // A run flags an applied edit it doubts, its own or another request's, for the editor to look at.
  r.post("/projects/:id/edit-flags", async c => {
    const body = await jsonBody(c, FlagEditRequest);
    const attempt = requestAttempt(c.req.raw), projectId = c.req.param("id");
    return c.json(ctx.db.transaction(() => {
      const task = requireProjectEditAttempt(ctx, attempt, projectId, body.taskId ?? attempt?.taskId);
      if (!task) throw badRequest("no_task", "Only a request's run flags an edit for the editor.");
      return flagEdit(ctx, projectId, requestOf(ctx, task), body);
    }, "immediate")(), 201);
  });

  // The editor kept edits. The runs of their request hear of it, so a doubt they settled isn't raised again.
  r.post("/projects/:id/kept-edits", async c => {
    const body = await jsonBody(c, KeepEditsRequest);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    ctx.db.transaction(() => {
      // The last Keep of what the request flagged has its decisions read for a rule.
      if (keepEdits(ctx, project.id, body).flagged) startDecisionCheck(ctx, project.id, body.threadId);
    }, "immediate")();
    return c.body(null, 204);
  });

  // The editor took a Keep back with ⌘Z: the edits wait on them again, and the runs of their request hear so.
  r.post("/projects/:id/kept-edits/undo", async c => {
    const body = await jsonBody(c, UnkeepEditsRequest);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    ctx.db.transaction(() => unkeepEdits(ctx, project.id, body), "immediate")();
    return c.body(null, 204);
  });

  r.get("/projects/:id/kept-edits", c => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const thread = c.req.query("thread");
    if (!thread) throw badRequest("no_thread", "Name the request with ?thread=.");
    const since = c.req.query("importsSince");
    return c.json({ kept: keptEdits(ctx, project.id, thread), ...(since && { imports: editorImportsSince(ctx, project.id, since) }) });
  });

  // AI-generated short titles for collapsed edit batches in the beta edits column (cached per batch key).

  r.post("/projects/:id/dialogue-cuts", async c => {
    const body = await jsonBody(c, DialogueCutsRequest);
    const attempt = requestAttempt(c.req.raw), projectId = c.req.param("id");
    const saver = body.taskId ?? attempt?.taskId;
    const { changes, carriedForward, editorDecided, heldForReview, alreadyRemoved, joinCrossfades, stagedForEditor, onFrames, droppedFromReview, replacedHeldCuts, slivers, settledApplied } =
      saveAsRequest(ctx, saver, owner => submitDialogueCuts(ctx, c.var.user, projectId, { ...body, taskId: owner },
        { checkAttempt: () => requireProjectEditAttempt(ctx, attempt, projectId, saver) }));
    return c.json({ changes: changes.map(change => {
      const { id, state, fromVersion, toVersion, description, intent } = change;
      return { id, state, fromVersion, toVersion, description, intent, timelineEdits: namedTimelineEdits(change) };
    }), ...(carriedForward && { carriedForward }),
      // Ranges the editor already called in an earlier part. Their call stands: this part's cuts there were left out, and
      // a staged cut they hadn't called that now sits right against footage they chose to keep is kept with it.
      ...(editorDecided && { editorDecided }), ...(heldForReview && { heldForReview }), ...(alreadyRemoved && { alreadyRemoved }),
      // The requested crossfade on the joins these cuts made: how many got it, and each join left a straight cut with why.
      ...(joinCrossfades && { joinCrossfades }),
      // What Scarlet changed on its own: confident cuts it staged, edges it put on frames or moved to close a flash
      // beside a cut or a join, earlier staged cuts it let go.
      ...(stagedForEditor && { stagedForEditor }), ...(onFrames && { onFrames }), ...(slivers && { slivers }), ...(droppedFromReview && { droppedFromReview }),
      // Held staged cuts that a cut applied as placed (unsureJoins cut) replaced with other edges.
      ...(replacedHeldCuts && { replacedHeldCuts }),
      // Staged cuts Scarlet checked and settled as cuts, never asked about, that went into the video with this save.
      ...(settledApplied && { settledApplied }),
      // The version to build on next: where the confident cuts left the edit.
      head: branchHead(ctx, projectId, branchForTask(ctx, projectId, saver)) }, 201);
  });

  r.get("/projects/:id/changes", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const state = c.req.query("state");
    // Peer replies always go through the media path filter in c.json.
    const rows = ctx.repos.changes.history(project.id, state ? ChangeState.parse(state) : undefined, c.req.header(PEER_HEADER) !== "1");
    const changes = rows.map(change => typeof change === "string" ? change : refreshEmptyLeftOut(ctx, project, change));
    for (const change of changes) if (typeof change !== "string") scheduleSpotCheck(ctx, change, project.settings.fps);
    if (!changes.some(change => typeof change === "string")) return c.json({ changes });
    const json = changes.map(change => typeof change === "string" ? change : JSON.stringify(change));
    return c.body(`{"changes":[${json.join(",")}]}`, 200, { "Content-Type": "application/json" });
  });

  r.on("GET", ["/changes/:changeId", "/projects/:projectId/changes/:changeId"], async (c) => {
    const saved = requireChange(c.req.param("changeId"), c.req.param("projectId"));
    const record = refreshEmptyLeftOut(ctx, requireProjectHeader(ctx, saved.projectId), saved);
    if (c.req.query("view") === "record") {
      return c.json({ change: record });
    }
    const change = await withSpots(record);
    return c.json({ change, diff: changeDiff(ctx, change) });
  });

  r.on("POST", ["/changes/:changeId/cut-review", "/projects/:projectId/changes/:changeId/cut-review"], async (c) => {
    const { restoredCuts, ontoVersion } = await jsonBody(c, z.object({
      restoredCuts: z.array(z.number().int().min(0)).optional(), ontoVersion: z.string().min(1).optional(),
    }));
    const change = requireChange(c.req.param("changeId"), c.req.param("projectId"));
    const result = prepareCutReview(ctx, change, restoredCuts, ontoVersion);
    return c.json(c.req.query("view") === "draft" ? { draft: result.draft, ontoVersion: result.ontoVersion, removed: result.removed } : result);
  });

  r.on("POST", ["/changes/:changeId/cut-assessments", "/projects/:projectId/changes/:changeId/cut-assessments"], async c => {
    const body = await jsonBody(c, z.object({ fromVersion: z.string(), toVersion: z.string(),
      assessments: z.array(CutAssessment.omit({ provisional: true, askOrder: true, revised: true }).extend({ amend: z.boolean().optional() })).min(1).max(500) }));
    const requested = () => requireChange(c.req.param("changeId"), c.req.param("projectId"));
    return c.json(await withCallSources(ctx, requested(), ctx.db.transaction(() => {
      const change = requested();
      const task = requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), change.projectId);
      return saveCutAssessments(ctx, change, task && requestOf(ctx, task), body);
    }, "immediate")));
  });

  r.on("PUT", ["/changes/:changeId/cut-choices", "/projects/:projectId/changes/:changeId/cut-choices"], async c => {
    const body = await jsonBody(c, CutChoicesRequest);
    return c.json({ change: ctx.db.transaction(() =>
      saveCutChoices(ctx, c.var.user, requireChange(c.req.param("changeId"), c.req.param("projectId")), body), "immediate")() });
  });

  r.on("POST", ["/changes/:changeId/staged-cuts/:index", "/projects/:projectId/changes/:changeId/staged-cuts/:index"], async c => {
    const body = await jsonBody(c, StagedCutRevision);
    const index = z.coerce.number().int().nonnegative().parse(c.req.param("index"));
    const attempt = requestAttempt(c.req.raw), change = requireChange(c.req.param("changeId"), c.req.param("projectId"));
    const saver = body.taskId ?? attempt?.taskId;
    return c.json(saveAsRequest(ctx, saver, owner => reviseStagedCut(ctx, c.var.user, change, index, { ...body, taskId: owner },
      () => requireProjectEditAttempt(ctx, attempt, change.projectId, saver))), 201);
  });

  r.post("/changes/:changeId/approve", async (c) => {
    const body = await jsonBody(c, ApproveRequest);
    if (body.spots?.length) await withSpotCapability(ctx, requireChange(c.req.param("changeId")));
    return c.json(ctx.db.transaction(() => approveChange(ctx, c.var.user, requireChange(c.req.param("changeId")), body), "immediate")());
  });

  r.post("/changes/:changeId/reject", async (c) => {
    const body = await jsonBody(c, z.object({ reason: z.string().optional() }));
    const change = ctx.db.transaction(() => rejectChange(ctx, c.var.user, requireChange(c.req.param("changeId")), body.reason), "immediate")();
    return c.json({ change });
  });

  r.post("/changes/:changeId/reopen", (c) => {
    const change = ctx.db.transaction(() => reopenChange(ctx, c.var.user, requireChange(c.req.param("changeId"))), "immediate")();
    return c.json({ change });
  });

  r.post("/changes/:changeId/revise", async (c) => {
    const body = await jsonBody(c, ReviseRequest);
    return c.json(ctx.db.transaction(() => reviseChange(ctx, c.var.user, requireChange(c.req.param("changeId")), body), "immediate")());
  });

  return r;
}
