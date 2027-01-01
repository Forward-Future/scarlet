import {
  chooseImageGenerator, chooseListener, chooseWatcher, imageGeneratorForAgent, mediaModelProfiles, supportedOptions,
  type AgentAvailability, type AgentHost, type Listener, type Task,
} from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { hostsWithOnline } from "./modelValidation.js";

const selectors = { listening: chooseListener, watching: chooseWatcher, imageGeneration: chooseImageGenerator };
const onlineAgents = (ctx: Ctx, getHosts?: () => readonly AgentHost[]) =>
  (getHosts ? getHosts() : hostsWithOnline(ctx)).filter(h => h.online).flatMap(h => h.agents);

function named(agents: AgentAvailability[], by: Listener): Listener {
  if (by.label) return by;
  const label = by.model ? agents.find(a => a.id === by.agent && a.modelLabels?.[by.model!])?.modelLabels?.[by.model] : undefined;
  return label ? { ...by, label } : by;
}

export function mediaHelperFor(ctx: Ctx, role: keyof typeof selectors, getHosts?: () => readonly AgentHost[]): Listener | undefined {
  const agents = onlineAgents(ctx, getHosts);
  const select = selectors[role];
  const chosen = select(agents, ctx.settings()[role]);
  if (!chosen) return undefined;
  if (!chosen.effort && !chosen.serviceTier) return named(agents, chosen);
  const profiles = mediaModelProfiles(agents, chosen, select);
  const tuning = supportedOptions(profiles, chosen.effort, chosen.serviceTier);
  return named(agents, { ...chosen, ...tuning });
}

export function sameHelper(task: Task, by: Listener): boolean {
  return task.agent === by.agent && task.model === by.model && task.effort === by.effort && task.serviceTier === by.serviceTier;
}

export function helperUsed(ctx: Ctx, { kind, agent, model, effort, serviceTier }: Task): Listener {
  const by = { agent, ...(model && { model }), ...(effort && { effort }), ...(serviceTier && { serviceTier }) };
  const generator = kind === "image_generate" ? imageGeneratorForAgent(agent) : undefined;
  return generator ? { ...by, label: generator.label } : named(onlineAgents(ctx), by);
}
