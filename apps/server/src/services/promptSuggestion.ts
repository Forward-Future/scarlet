import { isAddRequest, isProjectEditTask, isRejectRequest, PROMPT_SUGGESTION_PREFIX, PromptSuggestion, skillCommands, styleGuideMentions, type Task } from "@scarlet/shared";
import type { Ctx } from "../context.js";

export function wantsPromptSuggestion(ctx: Ctx, task: Task): boolean {
  return isProjectEditTask(task) && task.createdBy.type === "human" && !task.context.changeId
    && !isAddRequest(task) && !isRejectRequest(task) && ctx.settings().promptSuggestions;
}

/** Strip the reserved line even if the editor switched suggestions off while the request was running. */
export function splitPromptSuggestion(text: string): { summary: string; promptSuggestion?: string } {
  if (!text.includes(PROMPT_SUGGESTION_PREFIX)) return { summary: text };
  const lines = text.trimEnd().split(/\r\n?|\n/);
  const reply = lines.filter(line => !line.trimStart().startsWith(PROMPT_SUGGESTION_PREFIX));
  if (reply.length === lines.length) return { summary: text };
  const summary = reply.join("\n").trim();
  const last = lines.at(-1)!.trimStart();
  // Keep the actual reply even when the draft line was misplaced or repeated.
  if (!summary || reply.length !== lines.length - 1 || !last.startsWith(PROMPT_SUGGESTION_PREFIX)) return { summary };
  const draft = last.slice(PROMPT_SUGGESTION_PREFIX.length);
  if (draft.includes(PROMPT_SUGGESTION_PREFIX)) return { summary };
  const parsed = PromptSuggestion.safeParse(draft);
  if (!parsed.success || skillCommands(parsed.data).length || styleGuideMentions(parsed.data).length) return { summary };
  return { summary, promptSuggestion: parsed.data };
}
