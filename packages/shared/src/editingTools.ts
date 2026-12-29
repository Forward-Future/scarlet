import type { Task } from "./tasks.js";
import { taskDialogueOperation } from "./skillCommands.js";

/** Only a local editor's own active chat request can ask for media outside the project.
 * The engine also checks the project and attempt on every call, including after consent. */
export function canImportRequestedMedia(task: Pick<Task, "kind" | "context" | "instruction"> & Partial<Task>): boolean {
  return task.kind === "edit" && !task.context.evidenceOnly && task.createdBy?.type === "human" && !!task.id && !!task.startedAt &&
    (task.state === "claimed" || task.state === "running") && !task.pendingHandOffs && !task.stagedCutRevision &&
    !task.context.spawnedFromTaskId && !task.context.fromLinkedComputer && !task.context.changeId &&
    taskDialogueOperation(task) !== "local-pauses";
}

/** One inventory for Settings and MCP registration. A session is offered the tools its harness can use (its
 * capabilities) and its request calls for: a skill edit or a side check gets only its own few
 * (`tool` in packages/mcp/src/server.ts). */
export const EDITING_TOOL_GROUPS = [
  { title: "Timeline editing", description: "Read the timeline, manage mixes and version history, trim dialogue, frame the picture, sync multi-camera angles, switch cameras and propose changes.",
    tools: ["project_get", "version_create", "mix_list", "mix_manage", "version_history", "version_restore", "timeline_get", "timeline_at", "timeline_diff", "timeline_propose", "timeline_first_cut", "timeline_sync_multicam", "timeline_switch_cameras", "timeline_crossfade_audio", "timeline_transition", "timeline_framing", "timeline_picture_sync"] },
  { title: "Speech and waveform", description: "Find a line, correct how a name is written, measure pauses and loudness, find the beat of a music track, and check the words and sound at each cut.",
    tools: ["transcript_get", "transcript_search", "transcript_fix", "timeline_transcript", "timeline_join_audit", "waveform_get", "sound_picture", "media_profile", "music_beats", "audio_sync", "dialogue_scan", "dialogue_check_join", "dialogue_check_repeats", "dialogue_apply_cuts", "dialogue_review_inspect", "dialogue_review_save", "dialogue_revise_cut"] },
  { title: "Screen text", description: "Read and search the words shown on screen in a recording, find where the speaker reads them aloud, and see where the picture changes.",
    tools: ["screen_text", "screen_reading", "screen_motion"] },
  { title: "Faces", description: "Find where the people are in the frame and where they look over time, check that their lips keep time with the sound, and match speakers to camera angles.",
    tools: ["faces", "lip_sync", "multicam_analyze"] },
  { title: "Review and delivery", description: "Manage edits in Needs review, Working and Done. Review notes, preview changes and export or publish your video.",
    tools: ["edits_list", "edit_manage", "change_get", "change_list", "edit_flag", "notes_list", "note_manage", "note_reply", "note_resolve", "render_request", "render_status", "mix_loudness", "export_manage"] },
  { title: "Requests and skills", description: "Inspect and manage tasks, queue, workspace status, project settings, media, learnings, skills, styles and preferences, report progress, ask editorial questions and hand work off to task models.",
    tools: ["scarlet_status", "tasks_list", "task_manage", "project_update", "media_manage", "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "task_log", "task_question", "independent_review", "hand_off", "skills_list", "learning_suggest", "skill_save_from_change", "skill_save_edit", "learn_session_get", "learn_video_frame", "learn_video_clip", "learn_video_audio", "learn_watch", "learn_listen", "learn_save_draft", "learn_preview_render"] },
  { title: "Motion graphics", description: "Draw graphics from web pages, search and fetch public images, fetch public sounds, capture pages and search or clip videos from the web, generate or edit images, and read the files and styles the editor gave.",
    tools: ["graphic_render", "graphic_get", "web_search", "web_image", "web_sound", "web_capture", "web_video", "image_generate", "image_prepare_references", "image_submit", "style_guide_save", "style_guide_get", "style_guide_sound_import", "style_guide_media_import", "style_guide_update", "style_guide_preview_render", "style_guide_preview_get", "style_guide_preview_backdrop", "attachment_read"] },
  { title: "Frame inspection", description: "Examine frames, measure and compare color, match a reference or track a region in a shot.",
    tools: ["media_frame", "timeline_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "screen_area", "color_analyze", "color_match", "color_track"] },
  { title: "Edit comparison", description: "Listen to source audio and watch video, or have a model that hears or watches do it for one that can't, and compare both sides of a suggested edit.",
    tools: ["change_review_cut", "source_audio", "listen", "watch_video", "watch", "playback_confirm"] },
  { title: "Caption generation", description: "Build captions from the transcript or import timed SubRip text.",
    tools: ["captions_generate", "captions_import_srt"] },
  { title: "Asset import and timeline export", description: "Bring in new assets, generate narration and export a timeline to another editor.",
    tools: ["media_find", "media_import", "media_wait", "narration_options", "narration_generate", "asset_add", "lut_create", "export_otio"] },
] as const satisfies ReadonlyArray<{ title: string; description: string; tools: readonly string[] }>;

export type ScarletToolName = typeof EDITING_TOOL_GROUPS[number]["tools"][number];
const AUTHORING_ONLY_TOOLS = new Set<ScarletToolName>([
  "image_prepare_references",
  "image_submit",
  "skill_save_from_change",
  "skill_save_edit",
  "style_guide_update",
  "style_guide_preview_render",
  "style_guide_preview_get",
  "style_guide_preview_backdrop",
  "learn_session_get",
  "learn_video_frame",
  "learn_video_clip",
  "learn_video_audio",
  "learn_watch",
  "learn_listen",
  "learn_save_draft",
  "learn_preview_render",
]);
export const SCARLET_TOOL_NAMES = EDITING_TOOL_GROUPS.flatMap(g => [...g.tools] as ScarletToolName[])
  .filter(name => !AUTHORING_ONLY_TOOLS.has(name));

