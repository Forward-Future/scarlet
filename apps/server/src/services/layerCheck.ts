import { EditLayer, requestsToSort, type QueueTask, type Task } from "@scarlet/shared";
import type { LayerCheckContext } from "@scarlet/mcp/prompt";
import type { Ctx } from "../context.js";
import { createTask, FINISHED_TASK, saveTask } from "./tasks.js";

/**
 * Read what each of these requests changes, when another could run beside it: one short run a request, with the
 * request's own model, that sees its words. A request whose check can't answer waits its turn, as every request about
 * the whole video did until 2026-12-03. True when it started any.
 */
export function startLayerChecks(ctx: Ctx, queue: readonly QueueTask[]): boolean {
  return requestsToSort(queue).filter(({ id, projectId }) => {
    const asked = ctx.repos.tasks.get(id);
    if (!asked || asked.agent === "api" || openCheck(ctx, asked)) return false;
    return createTask(ctx, {
      projectId, kind: "layer_check", agent: asked.agent, model: asked.model, fast: asked.fast,
      instruction: "Which parts of the video does this request change?",
      context: { checksTaskId: id, branch: asked.context.branch }, createdBy: { type: "scarlet", name: "Scarlet" },
    });
  }).length > 0;
}

const openCheck = (ctx: Ctx, asked: Task) => ctx.repos.tasks.count(
  "kind = 'layer_check' AND state IN ('queued', 'claimed', 'running') AND json_extract(json, '$.context.checksTaskId') = ?", [asked.id]) > 0;

export function layerCheckContext(ctx: Ctx, check: Task): LayerCheckContext {
  const asked = check.context.checksTaskId ? ctx.repos.tasks.get(check.context.checksTaskId) : null;
  return {
    asked: asked?.instruction ?? "",
    skills: (asked?.context.skillIds ?? []).flatMap(id => ctx.repos.skills.get(id) ?? []),
  };
}

/** Only an answer that is nothing but parts counts: one that explains itself may be hedging. */
function layersIn(answer: string | null | undefined): EditLayer[] {
  const words = answer?.toLowerCase().match(/[a-z]+/g) ?? [];
  const layers = words.flatMap(word => EditLayer.safeParse(word).data ?? []);
  return layers.length === words.length ? [...new Set(layers)] : [];
}

export function saveLayers(ctx: Ctx, check: Task): void {
  const asked = check.context.checksTaskId ? ctx.repos.tasks.get(check.context.checksTaskId) : null;
  if (!asked || FINISHED_TASK.has(asked.state)) return;
  const layers = check.state === "done" ? layersIn(check.summary) : [];
  saveTask(ctx, { ...asked, context: { ...asked.context, layers } });
  ctx.log(`[queue] ${asked.id} changes ${layers.join(", ") || "what couldn’t be told"}`);
}
