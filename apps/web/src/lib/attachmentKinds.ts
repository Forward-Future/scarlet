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

/** Local preview URLs for images attached in this window so thumbnails show immediately. */
const previews = new Map<string, string>();

export function rememberAttachmentPreview(attachmentId: string, url: string) {
  previews.set(attachmentId, url);
}

/** URL to load an attachment's file from the local preview cache or the project's attachment route. */
export function attachmentUrl(projectId: string, attachmentId: string) {
  return previews.get(attachmentId) ?? api.fileUrl(`/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`);
}
