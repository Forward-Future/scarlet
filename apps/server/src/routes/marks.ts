import { Hono } from "hono";
import { UpdateEditorMarksRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { renderAnnotatedMarkedFrame } from "../services/annotateFrame.js";
import { getEditorMarks, updateEditorMarks } from "../services/editorMarks.js";
import { jsonBody, optionalNumberParam, requireProjectHeader } from "./util.js";

export function markRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.get("/projects/:id/marks", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(getEditorMarks(project.id));
  });

  r.post("/projects/:id/marks", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, UpdateEditorMarksRequest);
    const marks = updateEditorMarks(project.id, body);
    ctx.bus.publish({ type: "marks.updated", projectId: project.id, marks });
    return c.json(marks);
  });

  r.get("/projects/:id/marks/image", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const requestedWidth = optionalNumberParam(c.req.query("width"), "width") ?? 1280;
    const width = Math.min(1920, Math.max(320, Math.round(requestedWidth)));
    const state = getEditorMarks(project.id);
    if (!state.markedFrame || state.markedFrame.marks.length === 0) {
      return c.body(null, 204);
    }
    try {
      const png = await renderAnnotatedMarkedFrame(ctx, project.id, state.markedFrame, width, c.req.raw.signal);
      return new Response(new Uint8Array(png), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      if (ctx.shutdown.aborted || c.req.raw.signal.aborted) {
        return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
      }
      throw error;
    }
  });

  return r;
}
