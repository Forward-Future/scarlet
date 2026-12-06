import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, forbidden } from "../errors.js";
import { settingsLine } from "../services/machine.js";
import { normalizeRemoteVideoFolders, videoFoldersInfo } from "../services/videoFolders.js";
import { availableTranscriptionProvider } from "../transcribe/index.js";
import { localRuntimeIssue, localRuntimeStatus, resolveLocalRuntime } from "../transcribe/localRuntime.js";
import { jsonBody } from "./util.js";

/** Why nothing can transcribe, in the editor's words, so Media can say it and offer the fix. */
async function transcriptionIssue(ctx: Ctx): Promise<string> {
  const s = ctx.settings().transcription;
  if (s.provider === "openai") return ctx.env.openaiKey ? "OpenAI transcription is unavailable." : "OpenAI transcription needs an API key.";
  // A library is left off only where no local runtime was found: each launch that finds one turns it on.
  return await localRuntimeIssue(resolveLocalRuntime(ctx, { ...s, provider: "whispercpp" })) ?? "Local transcription is unavailable.";
}

export function settingsRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.get("/settings", async (c) => {
    const raw = ctx.settings();
    // Local folder paths stay on this computer and never cross a peer link.
    const settings = fromLinkedComputer() ? { ...raw, remoteVideoFolders: [] } : raw;
    const transcriptionAvailable = !!await availableTranscriptionProvider(ctx);
    return c.json({ settings, transcriptionAvailable, telemetryUnavailable: ctx.telemetry.unavailable,
      ...!transcriptionAvailable && { transcriptionIssue: await transcriptionIssue(ctx) } });
  });

  r.get("/settings/local-model", async (c) => c.json(await localRuntimeStatus(ctx)));

  r.get("/settings/video-folders", async (c) => {
    if (fromLinkedComputer()) throw forbidden("Video folders are configured on that computer.");
    return c.json(await videoFoldersInfo(ctx));
  });

  r.patch("/settings", async (c) => {
    const patch = await jsonBody(c, z.record(z.unknown()));
    if ("dialogue" in patch) throw badRequest("dialogue_settings_moved", "Dialogue preferences are in your skills now: edit the one that guides the dialogue pass.");
    if ("remoteVideoFolders" in patch) {
      if (patch.remoteVideoFolders === null) {
        patch.remoteVideoFolders = [];
      } else {
        const list = z.array(z.string().min(1).max(4096)).max(64).safeParse(patch.remoteVideoFolders);
        if (!list.success) throw badRequest("invalid_video_folder", "Choose valid folders on this computer.");
        patch.remoteVideoFolders = normalizeRemoteVideoFolders(ctx, list.data);
      }
    }
    const previous = ctx.settings().render;
    const before = settingsLine(ctx.settings());
    const settings = ctx.repos.settings.update(patch);
    ctx.telemetry.refreshPreference();
    const after = settingsLine(settings);
    if (after !== before) ctx.log(`[lifecycle] settings_changed ${after}`);
    if (previous.hwaccel !== settings.render.hwaccel || previous.previewHeight !== settings.render.previewHeight) {
      ctx.bus.publish({ type: "render.settings.updated" });
    }
    return c.json({ settings });
  });

  return r;
}
