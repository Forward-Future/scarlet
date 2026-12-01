import { compareWaitingQuestions, type Task, type TaskEvent } from "@scarlet/shared";

export interface QuestionQueueState {
  scope: string;
  entries: { id: string; question: string }[];
}

export const isWaitingQuestion = (task: Task) =>
  task.kind !== "transcribe" && task.state === "waiting_for_user" && !!task.question;

function latestQuestionEventAt(task: Task, taskEvents?: Record<string, TaskEvent[]>): string | undefined {
  const events = taskEvents?.[task.id];
  if (!events?.length) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "question" && event.at) return event.at;
  }
  return undefined;
}

/**
 * Maintain a strict FIFO queue of waiting questions for the active project and branch.
 *
 * Questions already in the queue stay in their current positions. Newly arriving questions are
 * ordered by when they were asked and appended to the end of the queue, so an incoming question
 * never interrupts or displaces the question the editor is currently answering.
 */
export function nextQuestionQueue(
  prev: QuestionQueueState | undefined,
  scope: string,
  tasks: readonly Task[],
  taskEvents?: Record<string, TaskEvent[]>,
): { state: QuestionQueueState; questions: Task[] } {
  const waiting = tasks.filter(isWaitingQuestion);
  const byId = new Map(waiting.map(t => [t.id, t]));
  const kept = prev && prev.scope === scope
    ? prev.entries.filter(entry => {
      const live = byId.get(entry.id);
      return !!live && live.question === entry.question;
    })
    : [];
  const keptIds = new Set(kept.map(e => e.id));
  const incoming = waiting
    .filter(t => !keptIds.has(t.id))
    .sort((a, b) => compareWaitingQuestions(a, b, t => latestQuestionEventAt(t, taskEvents)));
  const entries = [
    ...kept,
    ...incoming.map(t => ({ id: t.id, question: t.question! })),
  ];
  return {
    state: { scope, entries },
    questions: entries.map(e => byId.get(e.id)!),
  };
}
