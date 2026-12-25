import { agentTarget, type Task, type TaskAttempt, type User } from "@scarlet/shared";
import { clock, newId, type Note } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest } from "../errors.js";
import { createTask, parseAssignTo } from "./tasks.js";
import { skillLead } from "./taskModels.js";
import { assertSelectedModelsAvailable } from "./modelValidation.js";
import { requireProjectLocalPauseTarget } from "./taskAttempt.js";
import { ensureBranchHead } from "./branches.js";
import { actorFor, agentName, authorName, logActivity, quote } from "./activity.js";

export interface CreateNoteInput {
  version?: string;
  branch?: string;
  branchId?: string;
  /** The raw file the note is about (Notes mode): `time` and `end` are seconds in that file. */
  mediaId?: string;
  time: number;
  end?: number;
  clipIds?: string[];
  skillIds?: string[];
  text: string;
  voiceTranscript?: string;
  assignTo?: string;
  effort?: string;
  serviceTier?: string;
  changeId?: string;
  allowUnavailableHelpers?: boolean;
  doubleCheck?: true;
}

/** Source notes belong to one file and are saved for the editor's later requests. */
export function validateSourceNote(ctx: Ctx, projectId: string, { mediaId, assignTo }: Pick<CreateNoteInput, "mediaId" | "assignTo">) {
  if (!mediaId) return;
  const media = ctx.repos.projects.getMedia(mediaId);
  if (!media || media.projectId !== projectId) throw badRequest("unknown_media", "That file isn’t in this project.");
  if (assignTo) throw badRequest("note_on_file_assigned", "A note on a raw file is kept for later, not sent to a model.");
}

/** Create a review note; optionally dispatch it to an agent as a `note` task. Never touches the timeline. */
export async function createNote(ctx: Ctx, user: User, projectId: string, input: CreateNoteInput, attempt?: TaskAttempt): Promise<{ note: Note; task?: Task }> {
  // The task names the note. Resolve its mix under the same write lock that queues it.
  return ctx.db.transaction(() => {
    const caller = requireProjectLocalPauseTarget(ctx, attempt, projectId);
    const mix = caller?.context ?? input;
    const project = input.mediaId ? ensureBranchHead(ctx, projectId) : ensureBranchHead(ctx, projectId, mix.branch, mix.branchId);
    validateSourceNote(ctx, project.id, input);
    // What the editor said is sent as they said it: the model reads their own words, never a rewording of them.
    const text = input.text;
    const ts = now();
    const assigned = input.assignTo ? parseAssignTo(input.assignTo, ctx.settings().defaultAgent) : null;
    const original = assigned && { ...assigned, effort: input.effort, serviceTier: input.serviceTier };
    const lead = original && original.agent !== "api" && !caller && !input.changeId
      ? skillLead(ctx, project.id, text, input.skillIds) : undefined;
    const target = lead ?? original;
    if (target) {
      assertSelectedModelsAvailable(ctx, {
        agent: target.agent,
        model: target.model,
        kind: "note",
        allowUnavailableHelpers: input.allowUnavailableHelpers,
      });
    }
    const author = caller
      ? { type: "agent" as const, id: caller.agent, name: caller.agent, model: caller.model }
      : actorFor(user);
    let note: Note = {
      id: newId("note"),
      projectId: project.id,
      version: input.version ?? project.head,
      ...(input.mediaId ? { mediaId: input.mediaId } : { branch: project.branch, branchId: project.branchId }),
      time: input.time,
      end: input.end,
      clipIds: input.clipIds ?? [],
      text,
      voiceTranscript: input.voiceTranscript,
      author,
      assignedTo: target ? agentTarget(target.agent, target.model) : undefined,
      changeId: input.changeId,
      state: target ? "in_progress" : "open",
      createdAt: ts,
      updatedAt: ts,
    };
    let task: Task | undefined;
    if (target) {
      task = createTask(ctx, {
        projectId: project.id,
        kind: "note",
        agent: target.agent,
        model: target.model,
        effort: target.effort,
        serviceTier: target.serviceTier,
        instruction: text,
        context: {
          ...(lead && original && { projectChoiceAtDispatch: original }),
          ...(input.allowUnavailableHelpers && { allowUnavailableHelpers: true }),
          ...(input.doubleCheck && { doubleCheck: true }),
          branch: project.branch,
          branchId: project.branchId,
          skillIds: input.skillIds,
          noteIds: [note.id],
          time: note.time,
          end: note.end,
          clipIds: note.clipIds,
          version: note.version,
          changeId: note.changeId,
        },
        createdBy: author,
      });
    }
    note = ctx.repos.notes.put(note);
    ctx.bus.publish({ type: "note.updated", projectId: note.projectId, note });
    logActivity(ctx, {
      projectId: note.projectId,
      actor: author,
      type: "note.added",
      summary: `${authorName(author)} ${input.voiceTranscript ? "said" : "noted"} at ${clock(note.time)}${note.mediaId ? ` in ${ctx.repos.projects.getMedia(note.mediaId)?.name ?? "a raw file"}` : ""}: ${quote(note.text, 120)}${task ? ` (sent to ${agentName(task.agent)})` : ""}`,
      data: { noteId: note.id, taskId: task?.id, threadId: task?.context.threadId },
    });
    return { note, task };
  }, "immediate")();
}
