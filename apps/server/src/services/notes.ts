import { agentTarget, type Task, type TaskAttempt, type User } from "@scarlet/shared";
import { clock, newId, type Note } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest } from "../errors.js";
import { createTask, parseAssignTo } from "./tasks.js";
import { assertSelectedModelsAvailable } from "./modelValidation.js";
import { requireProjectLocalPauseTarget } from "./taskAttempt.js";
import { ensureBranchHead } from "./branches.js";
import { actorFor, agentName, logActivity, quote } from "./activity.js";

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
  audioPath?: string;
  assignTo?: string;
  effort?: string;
  serviceTier?: string;
  changeId?: string;
  allowUnavailableHelpers?: boolean;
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
    const target = input.assignTo ? parseAssignTo(input.assignTo, ctx.settings().defaultAgent) : null;
    if (target) {
      assertSelectedModelsAvailable(ctx, {
        agent: target.agent,
        model: target.model,
        kind: "note",
        allowUnavailableHelpers: input.allowUnavailableHelpers,
      });
    }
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
      audioPath: input.audioPath,
      author: actorFor(user),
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
        effort: input.effort,
        serviceTier: input.serviceTier,
        instruction: text,
        context: {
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
        createdBy: actorFor(user),
      });
    }
    note = ctx.repos.notes.put(note);
    ctx.bus.publish({ type: "note.updated", projectId: note.projectId, note });
    logActivity(ctx, {
      projectId: note.projectId,
      actor: actorFor(user),
      type: "note.added",
      summary: `${user.name} ${input.voiceTranscript ? "said" : "noted"} at ${clock(note.time)}${note.mediaId ? ` in ${ctx.repos.projects.getMedia(note.mediaId)?.name ?? "a raw file"}` : ""}: ${quote(note.text, 120)}${task ? ` (sent to ${agentName(task.agent)})` : ""}`,
      data: { noteId: note.id, taskId: task?.id, threadId: task?.context.threadId },
    });
    return { note, task };
  }, "immediate")();
}
