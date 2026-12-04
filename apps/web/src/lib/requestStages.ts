import { ProgressStage, type TaskEvent } from "@scarlet/shared";
import { readsPlain } from "./taskActivity";

const plain = (text: string) => readsPlain(text) && !/\*\*|^(?:#{1,6}|[-*•]|\d+[.)])\s/u.test(text);
const keyOf = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[.!?…]+$/, "").toLowerCase();

/** One request, including its resumes. Only a posted result earns a check when the next stage starts.
 * A tool call, a plan or a bare heading is never evidence that anything finished. */
export function requestStages(events: readonly TaskEvent[], earlier: readonly (readonly TaskEvent[] | undefined)[] = []): ProgressStage[] {
  const stages = new Map<string, ProgressStage>();
  for (const history of [...earlier, events]) {
    for (const event of history ?? []) {
      if (event.type !== "log" || event.data?.kind !== "editor_progress" || !event.data.stage) continue;
      const parsed = ProgressStage.safeParse(event.data);
      if (!parsed.success || !plain(parsed.data.stage)) continue;
      const { stage, stageResult } = parsed.data;
      const key = keyOf(stage);
      if (!key) continue;
      const previous = stages.get(key);
      const result = stageResult && plain(stageResult) && keyOf(stageResult) !== key ? stageResult : previous?.stageResult;
      // Revisiting a stage makes it current again, with just its latest result.
      stages.delete(key);
      stages.set(key, { stage: previous?.stage ?? stage, stageResult: result });
    }
  }
  const all = [...stages.values()];
  return all.filter((s, i) => s.stageResult || i === all.length - 1);
}

/** A stage update can repeat its heading or result. The ring still shows work is ongoing. */
export function stageActivity(current: ProgressStage, words: string) {
  const key = keyOf(words);
  if (!key || key === keyOf(current.stage) || key === keyOf(current.stageResult ?? "") || !plain(words)) return;
  return words;
}
