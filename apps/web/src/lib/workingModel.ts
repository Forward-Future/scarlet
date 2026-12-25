import { useCallback } from "react";
import { imageGeneratorForAgent, type Task } from "@scarlet/shared";
import { taskModelName } from "../components/shell/TaskModelsSettings";
import { useHostsStore } from "../stores/hosts";
import { useProjectStore } from "../stores/project";
import { isActiveTask, isWorkingTask } from "./taskRun";

/**
 * Which model is doing a request's work right now, for the hover on its row in Working: the model the editor chose in
 * Task models while the request has handed a piece of its work there ("B-roll · Gemini 3 Pro"), the Hearing or Vision
 * model while a check is running ("Hearing · GPT-6 Astra Audio", "Vision · Gemini 4 Neon"), else the request's own
 * model ("Claude Opus 4.5"). Nothing for a request that isn't at work.
 */
export function workingModel(
  request: Pick<Task, "id" | "state"> | undefined,
  tasks: readonly Pick<Task, "id" | "agent" | "model">[],
  handOffs: readonly Pick<Task, "agent" | "model" | "state" | "context" | "kind">[],
  hosts: Parameters<typeof taskModelName>[0],
): string | undefined {
  if (!request || !isWorkingTask(request.state)) return undefined;
  const handedTo = handOffs.filter(h => h.context.checksTaskId === request.id && isActiveTask(h.state)).at(-1);
  if (handedTo) {
    const role = handedTo.kind === "listen_check"
      ? handedTo.context.watchCheck ? "Vision" : "Hearing"
      : handedTo.kind === "image_generate"
      ? "Image generation"
      : handedTo.kind === "watch_review_check"
      ? "Final review"
      : handedTo.context.handOff?.name ?? "Handed off";
    const generator = handedTo.kind === "image_generate" ? imageGeneratorForAgent(handedTo.agent) : undefined;
    return `${role} · ${generator?.label ?? taskModelName(hosts, handedTo)}`;
  }
  const own = tasks.find(t => t.id === request.id);
  return own ? taskModelName(hosts, own) : undefined;
}

/** The short name of the model a request has actively handed off to (e.g. "Opus 5.5"), or undefined when working directly. */
export function handedOffModel(
  request: Pick<Task, "id" | "state"> | undefined,
  handOffs: readonly Pick<Task, "agent" | "model" | "state" | "context" | "kind">[],
  hosts: Parameters<typeof taskModelName>[0],
): string | undefined {
  if (!request || !isWorkingTask(request.state)) return undefined;
  const handedTo = handOffs.filter(h => h.kind === "hand_off" && h.context.checksTaskId === request.id && isActiveTask(h.state)).at(-1);
  return handedTo ? taskModelName(hosts, handedTo) : undefined;
}

type WorkingTask = Pick<Task, "id" | "agent" | "model">;
let read: readonly Task[] | undefined;
let working: readonly WorkingTask[] = [];

/** The requests at work and their models: the same list until one of those changes, whatever else in the task list does. */
function workingTasks(tasks: readonly Task[] | undefined) {
  if (tasks === read) return working;
  read = tasks;
  const next = (tasks ?? []).filter(t => isWorkingTask(t.state));
  if (next.length !== working.length || next.some((t, i) => t.id !== working[i]!.id || t.agent !== working[i]!.agent || t.model !== working[i]!.model)) working = next;
  return working;
}

/** `workingModel`, read from the open project and the models signed in. */
export function useWorkingModel() {
  // Every request in the chat reads this, and a transcription's progress replaces the task list several times a second.
  const tasks = useProjectStore(s => workingTasks(s.current?.tasks));
  const handOffs = useProjectStore(s => s.current?.handOffs);
  const hosts = useHostsStore(s => s.hosts);
  return useCallback((request: Pick<Task, "id" | "state"> | undefined) =>
    workingModel(request, tasks, handOffs ?? [], hosts), [tasks, handOffs, hosts]);
}

/** `handedOffModel`, read from the open project and the models signed in. */
export function useHandedOffModel() {
  const handOffs = useProjectStore(s => s.current?.handOffs);
  const hosts = useHostsStore(s => s.hosts);
  return useCallback((request: Pick<Task, "id" | "state"> | undefined) =>
    handedOffModel(request, handOffs ?? [], hosts), [handOffs, hosts]);
}
