import { agentTarget, type Task, type User } from "@scarlet/shared";
import { clock, newId, type Note } from "@scarlet/timeline";
import { cleanupNote } from "../cleanup.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { createTask, parseAssignTo } from "./tasks.js";
import { ensureProjectHead } from "./timeline.js";
import { actorFor, agentName, logActivity, quote } from "./activity.js";

export interface CreateNoteInput {
  version?: string;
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
}

/** Source notes belong to one file and are saved for the editor's later requests. */
export function validateSourceNote(ctx: Ctx, projectId: string, { mediaId, assignTo }: Pick<CreateNoteInput, "mediaId" | "assignTo">) {
  if (!mediaId) return;
  const media = ctx.repos.projects.getMedia(mediaId);
  if (!media || media.projectId !== projectId) throw badRequest("unknown_media", "That file isn’t in this project.");
  if (assignTo) throw badRequest("note_on_file_assigned", "A note on a raw file is kept for later, not sent to a model.");
}

/** Create a review note; optionally dispatch it to an agent as a `note` task. Never touches the timeline. */
export async function createNote(ctx: Ctx, user: User, projectId: string, input: CreateNoteInput, signal?: AbortSignal): Promise<{ note: Note; task?: Task }> {
  const project = ensureProjectHead(ctx, projectId);
  let text = input.text;
  if (input.voiceTranscript && !input.mediaId) {
    const cleaned = await cleanupNote(ctx, input.voiceTranscript, { time: input.time, end: input.end, clipIds: input.clipIds }, signal);
    if (cleaned) text = cleaned;
  }
  const ts = now();
  const target = input.assignTo ? parseAssignTo(input.assignTo, ctx.settings().defaultAgent) : null;
  let note: Note = {
    id: newId("note"),
    projectId: project.id,
    version: input.version ?? project.head,
    ...(input.mediaId && { mediaId: input.mediaId }),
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
  // The task names the note, so a note that fails to save must not leave its task queued.
  return ctx.db.transaction(() => {
    // Cleanup waits on a provider, and meanwhile the project may have gone to the Trash or been removed for good.
    if (!ctx.repos.projects.header(project.id)) throw notFound("project");
    validateSourceNote(ctx, project.id, input);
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
