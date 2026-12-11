import {
  AGENT_LABEL, AgentId, hearingModels, imageGenerationModels, imageGeneratorForAgent, listenerKey, mediaModelKey, watchingModels,
  type MediaPreferencePrompt, type MediaPreferenceRequest, type ServerSettings,
} from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden } from "../errors.js";
import { availableTranscriptionProvider } from "../transcribe/index.js";
import { settingsLine } from "./machine.js";
import { hostsWithOnline } from "./modelValidation.js";

const labels = { listening: "Hearing", watching: "Vision", imageGeneration: "Image generation" };
const helperKeys = ["listening", "watching", "imageGeneration"] as const;

function transcriptionLabel(settings: ServerSettings["transcription"]) {
  if (settings.provider === "openai") return "OpenAI Whisper (cloud)";
  if (settings.provider === "elevenlabs") return "ElevenLabs (cloud)";
  if (settings.provider === "none") return "Unavailable";
  return "Local transcription";
}

function display(key: typeof helperKeys[number], value: string) {
  if (value === "auto") return "Automatic";
  if (value === "off") return "Off";
  const [id, ...parts] = value.split(":");
  const agent = AgentId.safeParse(id);
  if (!agent.success) return value;
  const provider = AGENT_LABEL[agent.data];
  const model = parts.join(":");
  if (key === "imageGeneration" && model === "default") return imageGeneratorForAgent(agent.data)?.label ?? provider;
  return model === "default" ? provider : `${provider} · ${model}`;
}

async function available(ctx: Ctx, provider: "openai" | "whispercpp") {
  const policy = ctx.repos.settings.transcriptionPolicy();
  return !!await availableTranscriptionProvider(ctx, { ...policy, settings: { ...policy.settings, provider } });
}

function helperChoices(ctx: Ctx) {
  const agents = hostsWithOnline(ctx).filter(h => h.online).flatMap(h => h.agents);
  return {
    listening: ["auto", ...hearingModels(agents).map(listenerKey)],
    watching: ["auto", ...watchingModels(agents).map(listenerKey)],
    imageGeneration: ["auto", "off", ...imageGenerationModels(agents).map(listenerKey)],
  };
}

export async function mediaPreferenceChoices(ctx: Ctx) {
  const providers = ["whispercpp", "openai"] as const;
  const enabled = await Promise.all(providers.map(p => available(ctx, p)));
  return { ...helperChoices(ctx), transcriptionProvider: providers.filter((_, i) => enabled[i]) };
}

/** Only choices the local editor can make. Keep model tuning on a repeat selection and never copy paths into a request. */
export async function requestMediaPreferences(ctx: Ctx, request: MediaPreferenceRequest,
  approve: (prompt: MediaPreferencePrompt) => Promise<boolean>, signal: AbortSignal) {
  const previous = ctx.settings();
  const changes: MediaPreferencePrompt["changes"] = [];
  const patch: Record<string, unknown> = {};
  const settings: MediaPreferenceRequest = {};
  const saved: string[] = [];
  const provider = request.transcriptionProvider;
  if (!Object.keys(request).length) throw badRequest("no_preferences", "Choose at least one media preference.");

  async function validate() {
    if (provider) {
      if (!await available(ctx, provider)) throw badRequest("unavailable_provider", provider === "openai"
        ? "OpenAI transcription needs a connected account with an API key."
        : "Local transcription is unavailable. Check the local model in Settings → Media.");
    }
    const choices = helperChoices(ctx);
    for (const key of helperKeys) {
      const value = request[key];
      if (value && !choices[key].includes(value)) {
        throw badRequest("unavailable_model", `${labels[key]} can’t use that model. Check mediaChoices in scarlet_status for available models.`);
      }
    }
  }
  function checkCurrent() {
    const current = ctx.settings();
    if (signal.aborted) throw forbidden("The media preference request was cancelled.");
    if ((provider && JSON.stringify(previous.transcription) !== JSON.stringify(current.transcription)) ||
        helperKeys.some(key => request[key] && JSON.stringify(previous[key]) !== JSON.stringify(current[key]))) {
      throw conflict("preferences_changed", "The editor changed these preferences. Read the current settings before asking again.");
    }
  }
  await validate();
  checkCurrent();
  for (const key of helperKeys) {
    const value = request[key];
    if (!value) continue;
    settings[key] = value;
    const old = mediaModelKey(previous[key]);
    if (value === old) continue;
    changes.push({ label: labels[key], before: display(key, old), after: display(key, value) });
    patch[key] = value;
    saved.push(key);
  }
  if (provider) {
    settings.transcriptionProvider = provider;
    if (previous.transcription.provider !== provider) {
      changes.push({ label: "Speech transcription", before: transcriptionLabel(previous.transcription),
        after: transcriptionLabel({ ...previous.transcription, provider }) });
      patch.transcription = { provider };
      saved.push("transcriptionProvider");
    }
  }
  if (changes.length) {
    if (!await approve({ changes, cloudTranscription: !!patch.transcription && provider === "openai" })) {
      throw forbidden("The editor did not approve these media preferences. No settings changed.");
    }
    // The editor or the available accounts can change while the dialog is open.
    await validate();
    checkCurrent();
    const applied = ctx.repos.settings.update(patch);
    if (patch.transcription) ctx.log(`[lifecycle] settings_changed ${settingsLine(applied)}`);
    ctx.bus.publish({ type: "media_import_access.updated", preferencesChanged: true });
  }
  return { saved, settings };
}
