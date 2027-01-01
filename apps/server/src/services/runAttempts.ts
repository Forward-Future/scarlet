import { PictureMarks, type Task, type TaskEvent } from "@scarlet/shared";
import type { Ctx } from "../context.js";

/** The run a task belongs to: its first attempt, which each resumed attempt names as `resumeRootId`. */
export const runRoot = (task: Pick<Task, "id" | "resumeRootId">): string => task.resumeRootId ?? task.id;

/**
 * Every attempt of a run, as a condition on the `tasks` table (unaliased) and its parameters: the first attempt and
 * each resume of it, in its own project.
 */
export function runAttempts(projectId: string, rootId: string): { where: string; params: [string, string, string] } {
  // Start from the two run ids' indexes. A project can have thousands of unrelated tasks.
  return { where: "+project_id = ? AND (id = ? OR json_extract(json, '$.resumeRootId') = ?)", params: [projectId, rootId, rootId] };
}

/** The ids of every attempt of a run, as a subquery to put in parentheses, and its parameters. */
export function runAttemptIds(projectId: string, rootId: string): { sql: string; params: [string, string, string] } {
  const { where, params } = runAttempts(projectId, rootId);
  // JSON links elsewhere have no column affinity. Keep these ids indexable when matched against them.
  return { sql: `SELECT +id FROM tasks WHERE ${where}`, params };
}

/** An editor answer changes the brief even when the timeline is still on the same version. */
export function latestAnswerId(ctx: Ctx, task: Task): string | undefined {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  const answer = ctx.db.prepare(`SELECT id FROM task_events INDEXED BY task_events_kind
    WHERE task_id IN (${attempts.sql}) AND event_kind = 'answer' ORDER BY rowid DESC LIMIT 1`)
    .get(...attempts.params) as { id: string } | undefined;
  return answer?.id;
}

/** Pair each `question` event with the `answer` that followed it. */
type EditorAnswer = { question: string; answer: string; attachmentIds?: string[]; mediaIds?: string[]; pictureMarks?: PictureMarks };
export function pairQuestionsAndAnswers(events: Pick<TaskEvent, "type" | "text" | "data">[]): EditorAnswer[] {
  const out: EditorAnswer[] = [];
  let pending: string | null = null;
  for (const e of events) {
    if (e.type === "question") pending = e.text;
    else if (e.type === "answer" && pending !== null) {
      const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined;
      const attachmentIds = ids(e.data?.attachmentIds), mediaIds = ids(e.data?.mediaIds);
      const marks = PictureMarks.safeParse(e.data?.pictureMarks);
      out.push({ question: pending, answer: e.text, ...(attachmentIds?.length && { attachmentIds }), ...(mediaIds?.length && { mediaIds }),
        ...(marks.success && { pictureMarks: marks.data }) });
      pending = null;
    }
  }
  return out;
}

/** Delegated edits and reviews start outside the conversation and need answers from every attempt. */
export function requestAnswers(ctx: Ctx, task: Task): EditorAnswer[] {
  const attempts = runAttempts(task.projectId, runRoot(task));
  return ctx.repos.tasks.select(attempts.where, attempts.params, "created_at, rowid")
    .flatMap(t => pairQuestionsAndAnswers(ctx.repos.taskEvents.list(t.id, "questionsAndAnswers")));
}
