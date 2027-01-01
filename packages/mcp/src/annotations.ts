import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ScarletToolName } from "@scarlet/shared";

/**
 * MCP tool annotations. Harnesses use them to run reads in parallel, retry
 * idempotent calls and decide which calls need approval.
 *
 * Every Scarlet edit creates a new timeline version and stays reversible, so no
 * tool is marked destructive. "Read" tools may start background preparation
 * (transcripts, scans, previews) but never change the project.
 */
const read: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const READ_TOOLS = new Set<string>([
  "project_get", "project_list", "timeline_get", "timeline_at", "timeline_diff", "timeline_transcript", "timeline_join_audit",
  "transcript_get", "transcript_search", "waveform_get", "sound_picture", "media_profile", "music_beats", "audio_sync",
  "dialogue_scan", "dialogue_check_join", "dialogue_review_inspect",
  "change_get", "change_list", "notes_list", "render_status", "export_report", "mix_loudness", "skills_list",
  "edits_list", "mix_list", "version_history", "tasks_list", "scarlet_status", "media_wait", "google_photos_wait",
  "color_analyze", "color_match", "color_track", "media_frame", "timeline_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "change_review_cut", "source_audio", "listen", "watch_video", "watch", "playback_confirm",
  "screen_text", "screen_reading", "screen_motion", "faces", "lip_sync", "multicam_analyze", "graphic_get", "attachment_read", "style_guide_get", "style_guide_preview_get",
  "learn_session_get", "learn_video_frame", "learn_video_clip", "learn_video_audio", "learn_watch", "learn_listen",
]);

/** A page or a video from the web: it changes nothing in the project, and what it reads is the open web. */
const fromWeb: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

/**
 * Work given to another model. The call saves nothing itself: it starts that model's run, or finds the one the same
 * brief started, and waits for it. Claude Code runs the calls of one message side by side only when they say they are
 * reads. As a write, each of five briefs sent together started once the one before had been waited for, the last
 * 15 minutes late, though `hand_off` asks for independent pieces to be launched together.
 */
const handsOff: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** Add new read-only tools to READ_TOOLS; anything else is treated as a write. */
export function toolAnnotations(name: ScarletToolName | string): ToolAnnotations {
  if (name === "hand_off" || name === "independent_review") return handsOff;
  if (name === "web_search" || name === "web_image" || name === "web_sound" || name === "web_capture" || name === "web_video") return fromWeb;
  if (name === "narration_options") return fromWeb;
  if (name === "narration_generate" || name === "google_photos_picker") return { ...write, openWorldHint: true };
  return READ_TOOLS.has(name) ? read : write;
}
