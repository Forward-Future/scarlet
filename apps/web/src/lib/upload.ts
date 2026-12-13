import { isPlayableMedia, type MediaAsset } from "@scarlet/timeline";
import { api, activeDevice } from "./client";
import { deviceCall } from "./linkedDevices";
import { isLink } from "./pendingImports";

const importChecks = new Map<string, (fraction: number) => void>();

export function reportImportCheck(importId: string, fraction: number) {
  importChecks.get(importId)?.(fraction);
}

export async function importLocalFile(projectId: string, path: string, onCheck: (fraction: number) => void, importId: string = crypto.randomUUID(), deferFormat = false, signal?: AbortSignal, folder?: string) {
  importChecks.set(importId, onCheck);
  const progress = activeDevice && !isLink(path) ? window.setInterval(() => {
    void deviceCall<{fraction:number}>("/progress/"+importId).then(({fraction})=>{if(fraction>0) importChecks.get(importId)?.(fraction);}).catch(()=>{});
  },500) : undefined;
  try {
    // A link downloads; a path is copied and reports its progress.
    const source = isLink(path) ? { url: path, importId } : { path, importId };
    const request = { ...source, ...(folder && { folder }), ...(deferFormat && { deferFormat }) };
    return (await (signal ? api.importMedia(projectId, request, signal) : api.importMedia(projectId, request))).media;
  } finally {
    window.clearInterval(progress);
    importChecks.delete(importId);
  }
}

export const MEDIA_FORMAT_HINT = "Common formats include MP4 and MOV video, WAV and MP3 audio, and PNG and JPEG images.";
export const MEDIA_FORMATS = "MP4, MOV, WAV, MP3, PNG, JPEG";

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
