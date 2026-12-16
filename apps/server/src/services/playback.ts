import { join } from "node:path";
import type { Project, TimeRange } from "@scarlet/timeline";
import type { Render } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { waitFor } from "../events.js";

/** `render` as it stands once it is over, or when `signal` ends. */
export async function waitForRender(ctx: Ctx, render: Render, signal: AbortSignal): Promise<Render> {
  while (!signal.aborted && (render.state === "queued" || render.state === "running")) {
    // A fast render can finish between enqueueing it and this reader subscribing. Read before
    // waiting so that a missed notification never adds the one-second cross-process poll delay.
    const latest = ctx.repos.renders.get(render.id);
    if (!latest) throw notFound(`render ${render.id}`);
    render = latest;
    if (render.state !== "queued" && render.state !== "running") break;
    // Other engine processes can publish into the same database without firing our bus.
    await waitFor(ctx.bus, "render.finished", 1000, e => e.renderId === render.id, signal);
  }
  return render;
}

export async function waitForPlayback(ctx: Ctx, asked: Render, signal: AbortSignal) {
  if (signal.aborted) return;
  const render = await waitForRender(ctx, asked, signal);
  // Its reader left while it was still being made.
  if (render.state === "queued" || render.state === "running") return;
  if (render.state !== "done" || !render.path) throw conflict("playback_unavailable", render.error || "Couldn’t prepare this section.");
  ctx.renders.playbackReady(render);
  return join(ctx.paths.renders(render.projectId), render.path);
}

/**
 * Both the published call and its player acquire the same immutable, self-contained MP4. It covers the whole playback
 * sections around the window, so it is assembled from the section cache and fills it for the full preview.
 * `urgent`: the card the editor has open, which goes ahead of guesses at the next one and isn't background work. Every
 * card's file was a guess until 2026-12-05, and so it ran on the efficiency cores while the editor waited for it.
 */
export function requestCutPlaybackFile(ctx: Ctx, project: Pick<Project, "id" | "settings">, version: string, range: TimeRange, owner: string,
  temporaryLevels?: true, urgent = false) {
  return ctx.renders.fullPreview(project, version) ?? ctx.renders.request({ projectId: project.id, version,
    kind: "segment", range: ctx.renders.sectionWindow(project, version, range), quality: "preview", speculative: !urgent, temporaryLevels }, owner);
}
