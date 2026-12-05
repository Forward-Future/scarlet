/** The agent runtimes Scarlet runs requests on, the hosts that run them, and the model options the editor picks. */
import { z } from "zod/v3";
import { Id } from "@scarlet/timeline";

/** Provider option IDs are also passed as CLI arguments on Windows. */
export const AgentOptionId = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i);
export const AgentEffort = AgentOptionId;

export const ModelTuning = z.object({
  effort: AgentEffort.optional(),
  serviceTier: AgentOptionId.optional(),
});

/**
 * Known agent runtimes. Hosts report which are installed and logged in. `ollama`, `lmstudio`, `openrouter` and
 * `custom` are model providers rather than harnesses: their runs go through Claude Code pointed at the provider
 * (`EXTRA_PROVIDERS`).
 */
export const AgentId = z.enum(["claude", "codex", "gemini", "api", "ollama", "lmstudio", "openrouter", "deepseek", "minimax", "custom"]);
export type AgentId = z.infer<typeof AgentId>;

/** What each agent is called, in the interface and in the sentences the engine keeps in a project's history. */
export const AGENT_LABEL: Record<AgentId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini",
  api: "API",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  custom: "Custom endpoint",
};

/**
 * Providers beside the three plans: two that run models on this computer, one that routes to many hosted models,
 * two Chinese models reached through their own Anthropic-compatible API, and a custom endpoint, any server or proxy
 * the editor names that speaks Anthropic's API (a company gateway, LiteLLM).
 * Each is offered only once it is set up (its server running, or its key or address saved), and Claude Code runs the
 * agent loop against its Anthropic-compatible endpoint, so Scarlet's tools and prompt are the same as for any other model.
 */
export const EXTRA_PROVIDERS = ["ollama", "lmstudio", "openrouter", "deepseek", "minimax", "custom"] as const satisfies readonly AgentId[];
export type ExtraProvider = typeof EXTRA_PROVIDERS[number];

export function isExtraProvider(agent: string | undefined): agent is ExtraProvider {
  return (EXTRA_PROVIDERS as readonly string[]).includes(agent ?? "");
}

/** The harness that runs an agent's loop: its own, or Claude Code for an extra provider. */
export function harnessOf(agent: AgentId): Exclude<AgentId, ExtraProvider> {
  return isExtraProvider(agent) ? "claude" : agent;
}

/**
 * Current frontier models recommended for editing, shown in the model selector out of the box for each CLI provider.
 * A provider's other models stay hidden until the editor turns them on in Settings › Models (or stars one), unless its
 * catalog has none of these (an older CLI).
 */
export const RECOMMENDED_MODELS: Partial<Record<AgentId, readonly string[]>> = {
  claude: ["opus", "fable"],
  codex: ["gpt-6.2-sol", "gpt-6.2-astra"],
  gemini: ["gemini-4-neon"],
};

/**
 * Providers that offer hundreds of models: their models stay out of the selector until the editor shows the ones they
 * want in Settings › Models (or stars one).
 */
export const OPT_IN_PROVIDERS: readonly AgentId[] = ["openrouter"];

/** The provider a model's name says it comes from, for a model no live host lists (Usage keeps every model run). */
export function providerOfModel(id: string): AgentId | null {
  const lower = id.toLowerCase();
  if (lower.startsWith("claude") || lower === "opus" || lower === "sonnet" || lower === "haiku") return "claude";
  if (lower.startsWith("gemini")) return "gemini";
  if (/^(gpt|o[1-9]|codex)/.test(lower)) return "codex";
  return null;
}

/** A model's name as people say it, read from a versioned Claude ID ("Claude Opus 5.5"); any other ID as it is. */
export function modelIdLabel(id: string): string {
  const [, family, major, minor] = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)-(\d+)$/.exec(id) ?? [];
  return family ? `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}.${minor}` : id;
}

/**
 * The harness that runs the models a desktop host lists as custom ones, by whose models they are: custom OpenAI
 * models run on Codex, custom Claude models on Claude Code, custom Gemini models on agy.
 */
export const CUSTOM_MODEL_HARNESS = { openai: "codex", claude: "claude", gemini: "gemini" } as const satisfies Record<string, AgentId>;

/** Where each extra provider is reached by default. A custom endpoint has none: it is wherever the editor says. */
export const PROVIDER_DEFAULT_URL: Record<Exclude<ExtraProvider, "custom">, string> = {
  ollama: "http://127.0.0.1:11434",
  lmstudio: "http://127.0.0.1:1234",
  openrouter: "https://openrouter.ai/api",
  // Claude Code adds `/v1/messages` itself.
  deepseek: "https://api.deepseek.com/anthropic",
  minimax: "https://api.minimaxi.com/anthropic",
};

/**
 * The models each hosted provider's Anthropic-compatible endpoint serves when it doesn't list them itself. DeepSeek's
 * and MiniMax's Anthropic endpoints may answer `/v1/models` with 404 or an empty list, so these keep a saved key
 * usable; a server that does list its models replaces them.
 */
export const PROVIDER_PRESET_MODELS: Partial<Record<ExtraProvider, readonly string[]>> = {
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  minimax: ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed"],
};

/**
 * How an extra provider is set up on a host: a server address for a local one, an API key for OpenRouter, and an
 * address with an optional key for a custom endpoint.
 */
export const ProviderSettings = z.object({
  ollama: z.object({ url: z.string().url().optional() }).optional(),
  lmstudio: z.object({ url: z.string().url().optional() }).optional(),
  openrouter: z.object({ apiKey: z.string().optional() }).optional(),
  deepseek: z.object({ apiKey: z.string().optional() }).optional(),
  minimax: z.object({ apiKey: z.string().optional() }).optional(),
  custom: z.object({ url: z.string().url().optional(), apiKey: z.string().optional() }).optional(),
});
export type ProviderSettings = z.infer<typeof ProviderSettings>;

/** Note assignments accept an agent alone or an agent and an exact CLI model ID. */
export function agentTarget(agent: AgentId, model?: string): string {
  return model ? `${agent}:${model}` : agent;
}

export function splitAgentTarget(value: string) {
  const sep = value.search(/[:/]/);
  return sep < 0 ? { agent: value, model: undefined } : { agent: value.slice(0, sep), model: value.slice(sep + 1) || undefined };
}

const ModelOption = z.object({ id: AgentOptionId, label: z.string().optional(), description: z.string().optional() });
export const ModelOptions = z.object({
  efforts: z.array(ModelOption),
  speeds: z.array(ModelOption),
  defaultEffort: AgentOptionId.optional(),
  defaultSpeed: AgentOptionId.optional(),
});
export type ModelOptions = z.infer<typeof ModelOptions>;
export type AgentEffort = z.infer<typeof AgentEffort>;

export const QuotaBucket = z.object({
  id: z.string(),
  /** Short human label for the bucket (e.g. "5-hour", "Weekly", "Gemini · 5h"). */
  label: z.string(),
  /** Window identifier when known (e.g. "5h", "weekly"). */
  window: z.string().optional(),
  /** Percentage of quota remaining, 0..100. */
  remainingPercent: z.number().min(0).max(100),
  /** ISO-8601 timestamp when this bucket resets, if reported. */
  resetsAt: z.string().optional(),
});
export type QuotaBucket = z.infer<typeof QuotaBucket>;

export const SubscriptionQuota = z.object({
  /** Subscription plan/tier label when reported by the CLI (e.g. "Max", "Pro", "Google AI Ultra"). */
  plan: z.string().optional(),
  /** Remaining quota buckets for this subscription provider. */
  buckets: z.array(QuotaBucket),
  /** True when the provider reports unlimited credits instead of metered buckets. */
  unlimited: z.boolean().optional(),
  /** ISO-8601 timestamp when this snapshot was read. */
  fetchedAt: z.string(),
});
export type SubscriptionQuota = z.infer<typeof SubscriptionQuota>;

export const AgentAvailability = z.object({
  id: AgentId,
  installed: z.boolean(),
  loggedIn: z.boolean().optional(),
  /** How the CLI is signed in: its own subscription (Claude Pro/Max, ChatGPT plan) or an API key. */
  auth: z.enum(["subscription", "api_key"]).optional(),
  /** Subscription tier when the CLI reports it (e.g. "max", "pro"). */
  plan: z.string().optional(),
  version: z.string().optional(),
  /** A newer published version of the CLI that the desktop app can update it to in place. */
  latestVersion: z.string().optional(),
  /** Model override the host will pass to the CLI (e.g. "opus", "gpt-5-codex"). */
  model: z.string().optional(),
  models: z.array(z.string()).optional(),
  /** Provider display names keyed by the model ID passed to the CLI. */
  modelLabels: z.record(z.string()).optional(),
  modelOptions: z.record(ModelOptions).optional(),
  /** Live subscription quota remaining. Omitted when using API-key auth or unavailable. */
  quota: SubscriptionQuota.optional(),
});
export type AgentAvailability = z.infer<typeof AgentAvailability>;

export const AgentHost = z.object({
  id: Id,
  userId: Id,
  name: z.string(),
  platform: z.string(),
  agents: z.array(AgentAvailability),
  online: z.boolean(),
  lastSeenAt: z.string().datetime().optional(),
});
export type AgentHost = z.infer<typeof AgentHost>;

export const RegisterHostRequest = z.object({
  name: z.string(),
  platform: z.string(),
  agents: z.array(AgentAvailability),
});
export type RegisterHostRequest = z.infer<typeof RegisterHostRequest>;

/** The agent and model the editor chose for a run, as the message box sends it. */
export const RunChoice = z.object({
  agent: AgentId.optional(),
  model: z.string().optional(),
  effort: AgentEffort.optional(),
  fast: z.boolean().optional(),
  serviceTier: AgentOptionId.optional(),
});
export type RunChoice = z.infer<typeof RunChoice>;
