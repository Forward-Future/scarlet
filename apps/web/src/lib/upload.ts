import { isPlayableMedia, type MediaAsset } from "@scarlet/timeline";
import { localApi } from "./client";
import { isLink } from "./pendingImports";

const importChecks = new Map<string, (fraction: number) => void>();

export function reportImportCheck(importId: string, fraction: number) {
  importChecks.get(importId)?.(fraction);
}

/** Copies or downloads a file into one of this computer's projects. Another computer's are sent theirs (lib/linkedDevices.ts). */
export async function importLocalFile(projectId: string, path: string, onCheck: (fraction: number) => void, importId: string = crypto.randomUUID(), deferFormat = false, signal?: AbortSignal, folder?: string) {
  importChecks.set(importId, onCheck);
  // A file's turn can come while a tab shows another computer's project.
  const client = localApi();
  try {
    // A link downloads; a path is copied and reports its progress.
    const source = isLink(path) ? { url: path, importId } : { path, importId };
    const request = { ...source, ...(folder && { folder }), ...(deferFormat && { deferFormat }) };
    return (await (signal ? client.importMedia(projectId, request, signal) : client.importMedia(projectId, request))).media;
  } finally {
    importChecks.delete(importId);
  }
}

export const MEDIA_FORMAT_HINT = "Common formats include MP4 and MOV video, WAV and MP3 audio, and PNG and JPEG images.";
export const MEDIA_FORMATS = "MP4, MOV, WAV, MP3, PNG, JPEG";

/** The second a thumbnail shows: one second in, or the middle of a shorter clip. A still has only its first frame. */
export function thumbTime(m: Pick<MediaAsset, "duration">): number {
  return m.duration ? Math.min(1, m.duration / 2) : 0;
}

export function isPreparingMedia(m: MediaAsset): boolean {
  return m.status === "ingesting" || (m.status === undefined && m.kind !== "image" && !m.duration);
}

const nativeSupport = new Map<string, boolean>();

/**
 * A recording with several audio tracks plays from its preview, made of the track Scarlet hears (or all of them mixed):
 * its original would play whichever track the player picks.
 */
export function playsChosenTrack(media: MediaAsset): boolean {
  return (media.kind === "video" || media.kind === "audio") && (media.audioStreams?.length ?? 0) > 1;
}

export function canPlayOriginal(media: MediaAsset): boolean {
  const type = media.originalPlaybackType;
  if ((media.kind !== "video" && media.kind !== "audio") || !type?.startsWith(`${media.kind}/`)) return false;
  if (playsChosenTrack(media)) return false;
  // The monitor checks HDR playback separately. Other players must use the tone-mapped preview.
  if (media.color?.hdr) return false;
  let supported = nativeSupport.get(type);
  if (supported === undefined) {
    supported = !!document.createElement("video").canPlayType(type);
    nativeSupport.set(type, supported);
  }
  return supported;
}

export function canPreviewMedia(media: MediaAsset): boolean {
  if (media.missing) return false;
  return media.previewMode === "on-demand" || isPlayableMedia(media) || canPlayOriginal(media);
}
