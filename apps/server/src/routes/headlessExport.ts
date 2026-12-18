import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod/v3";
import { fileInDirectoryAsync } from "@scarlet/render";
import { timelineDuration, type Project } from "@scarlet/timeline";
import { accessToken, bearerToken, type AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, conflict, forbidden, HttpError } from "../errors.js";
import { waitFor } from "../events.js";
import { listBranches, resolveBranchHeader } from "../services/branches.js";
import { exportReport } from "../services/exportReport.js";
import { exportFileNames } from "../services/fileName.js";
import { prepareHeadlessOutput } from "../services/headlessOutput.js";
import { requestAttempt } from "../services/taskAttempt.js";
import { resolveTimeline } from "../services/timeline.js";
import { jsonBody, requireProjectHeader } from "./util.js";

const destination = z.object({ out: z.string().min(1).max(255) }).strict();
/** Several mixes in one request, each saved under a name made from the template. */
const several = z.object({
  mixes: z.union([z.literal("all"), z.array(z.string().min(1).max(255)).min(1).max(100)]), name: z.string().min(1).max(255),
}).strict();

type Edit = Pick<Project, "id" | "settings"> & { version: string };

/** The version a mix is on now, with its own settings. Later changes to the mix don't reach an export that has begun. */
function currentEdit(ctx: Ctx, project: ReturnType<typeof requireProjectHeader>): Edit {
  if (!project.head || timelineDuration(resolveTimeline(ctx, project)) <= 0) {
    throw badRequest("empty_timeline", "Add footage to the timeline before exporting.");
  }
  return { id: project.id, settings: project.settings, version: project.head };
}

async function saveVideo(ctx: Ctx, { id: projectId, version, settings }: Edit,
  output: Awaited<ReturnType<typeof prepareHeadlessOutput>>, signal: AbortSignal) {
  const owner = randomUUID();
  const render = await ctx.renders.withSources(projectId, version, () => {
    signal.throwIfAborted();
    return ctx.renders.request({ projectId, version, kind: "full", quality: "delivery", range: null,
      projectSettings: settings }, owner);
  });
  try {
    for (;;) {
      signal.throwIfAborted();
      const current = ctx.repos.renders.get(render.id);
      if (!current || current.projectId !== projectId || current.version !== version) {
        throw conflict("render_unavailable", "The export is no longer available.");
      }
      if (current.state === "done") {
        const file = current.path && await fileInDirectoryAsync(ctx.paths.renders(projectId), current.path);
        if (!file) throw conflict("render_unavailable", "The finished video is no longer available. Try exporting again.");
        await output.publish(file, signal);
        return render.id;
      }
      if (current.state !== "running" && current.state !== "queued") {
        throw conflict("render_failed", current.error || "Scarlet could not render this video.");
      }
      // A different engine can finish the same render without sending an event to this process.
      await waitFor(ctx.bus, "render.finished", 1000, event => event.renderId === render.id, signal);
    }
  } finally {
    ctx.renders.release(render.id, owner);
  }
}

// Headers were sent before rendering. The CLI checks the final result before reporting success.
const failure = (error: unknown, signal: AbortSignal) => ({
  message: error instanceof HttpError ? error.message : signal.aborted ? "The export was interrupted." : "Scarlet could not save this video.",
});

/**
 * Save several mixes one after another, each as it was when the request arrived. A mix that can't be exported, or whose
 * file is already there, says so in its place and the rest go on.
 */
function saveMixes(ctx: Ctx, projectId: string, body: z.infer<typeof several>, signal: AbortSignal) {
  const mixes = body.mixes === "all" ? listBranches(ctx, projectId).map(mix => mix.name) : [...new Set(body.mixes)];
  const names = exportFileNames(body.name, requireProjectHeader(ctx, projectId).name, mixes);
  if (!names) throw badRequest("invalid_output", "Name the files with {project} and {mix} and no folder, for example {project} - {mix}.");
  const jobs = mixes.map((mix, i): { mix: string; out: string; edit?: Edit; error?: { message: string } } => {
    const file = { mix, out: names[i]! };
    try { return { ...file, edit: currentEdit(ctx, resolveBranchHeader(ctx, projectId, mix)) }; }
    catch (error) { return { ...file, error: failure(error, signal) }; }
  });
  return async () => {
    const files = [];
    for (const { mix, out, edit, error } of jobs) {
      if (!edit) {
        files.push({ mix, out, error });
        continue;
      }
      try {
        signal.throwIfAborted();
        const output = await prepareHeadlessOutput(ctx.options.headless!.exportDir!, out, ctx.options.env);
        const renderId = await saveVideo(ctx, edit, output, signal).finally(() => output.close());
        // The saved file is a copy of this render, byte for byte. A reading that fails leaves the export saved.
        const render = ctx.repos.renders.get(renderId);
        files.push({ mix, out, version: edit.version, renderId, ...(render && { check: await exportReport(ctx, render, mix) }) });
      } catch (error) { files.push({ mix, out, error: failure(error, signal) }); }
    }
    return { projectId, files };
  };
}

/** This route is never registered on desktop. An editor session or a task cannot authorize a file export. */
export function headlessExportRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  r.post("/projects/:id/headless-export", async c => {
    const folder = ctx.options.headless?.exportDir;
    if (!folder) throw forbidden("Start the headless engine with --export-dir to allow file exports.");
    if (fromLinkedComputer() || requestAttempt(c.req.raw) || bearerToken(c.req.header("authorization")) !== accessToken(ctx)) {
      throw forbidden("Only a local client with the library token can export a video.");
    }
    const body = await jsonBody(c, z.union([destination, several]), 64 * 1024);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const disconnected = new AbortController();
    // Capture this project's lifetime before touching disk. Deleting and restoring a project
    // while the folder is checked must not transfer the export to its new lifetime.
    const signal = AbortSignal.any([ctx.shutdown, ctx.projectSignal(project.id), c.req.raw.signal, disconnected.signal]);
    let save: () => Promise<object>;
    if ("mixes" in body) save = saveMixes(ctx, project.id, body, signal);
    else {
      const { out } = body, edit = currentEdit(ctx, project);
      const output = await ctx.track(prepareHeadlessOutput(folder, out, ctx.options.env), project.id);
      if (signal.aborted) {
        await output.close();
        throw conflict("export_interrupted", "The export was interrupted.");
      }
      save = async () => {
        const renderId = await saveVideo(ctx, edit, output, signal).finally(() => output.close());
        return { projectId: project.id, version: edit.version, renderId, out };
      };
    }
    c.header("Content-Type", "application/json");
    c.header("Cache-Control", "no-store");
    return stream(c, async reply => {
      reply.onAbort(() => disconnected.abort());
      // Send JSON whitespace while encoding. Long exports keep a single request alive without a client polling loop.
      void reply.write(" ");
      const heartbeat = setInterval(() => { void reply.write(" "); }, 15_000);
      try {
        await reply.write(JSON.stringify(await ctx.track(save(), project.id)));
      } catch (error) {
        await reply.write(JSON.stringify({ error: failure(error, signal) }));
      } finally { clearInterval(heartbeat); }
    });
  });
  return r;
}
