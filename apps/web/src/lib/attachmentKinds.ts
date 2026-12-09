import type { IconName } from "../components/ui/primitives";
import { api } from "./client";

export type AttachmentKind = "image" | "audio" | "video" | "file";

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|svg|heic|heif|avif|bmp|tiff?|ico)$/i;
const AUDIO_EXT = /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|aiff?|opus|caf|wma|weba)$/i;
const VIDEO_EXT = /\.(?:mp4|mov|webm|mkv|m4v|avi|mts|mxf)$/i;

/** Classify a chat attachment for its thumbnail or icon in the composer and chat bubbles. */
export function attachmentKind(name: string, mime?: string): AttachmentKind {
  if (mime?.startsWith("image/") || IMAGE_EXT.test(name)) return "image";
  if (mime?.startsWith("audio/") || AUDIO_EXT.test(name)) return "audio";
  if (mime?.startsWith("video/") || mime === "application/mxf" || VIDEO_EXT.test(name)) return "video";
  return "file";
}

export function attachmentIcon(kind: AttachmentKind): IconName {
  return kind === "image" ? "image" : kind === "audio" ? "audio" : kind === "video" ? "film" : "file";
}

/** Keep the latest sent pictures ready for chat. Older pictures load from the project. */
const previews = new Map<string, { projectId: string; url: string }>();
const MAX_PREVIEWS = 20;

function releasePreview(id: string) {
  const entry = previews.get(id);
  if (entry) URL.revokeObjectURL?.(entry.url);
  previews.delete(id);
}

export function rememberAttachmentPreview(projectId: string, attachmentId: string, url: string) {
  if (previews.get(attachmentId)?.url === url) return;
  releasePreview(attachmentId);
  previews.set(attachmentId, { projectId, url });
  if (previews.size > MAX_PREVIEWS) releasePreview(previews.keys().next().value!);
}

export function clearAttachmentPreviews(projectId: string) {
  for (const [id, entry] of previews) if (entry.projectId === projectId) releasePreview(id);
}

export function attachmentUrl(projectId: string, attachmentId: string) {
  const entry = previews.get(attachmentId);
  return entry?.projectId === projectId ? entry.url : api.fileUrl(`/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`);
}
