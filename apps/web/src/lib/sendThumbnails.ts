import type { FileSend } from "@scarlet/shared";
import { localApi } from "./client";

const AUDIO = /\.(wav|mp3|m4a|aac|flac|aif|aiff|ogg|opus)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|heic|heif|jfif|tiff?|bmp|svg|avif)$/i;
const LINK = /^https?:\/\//i;

/** Whether a file in a FileSend may have a visual preview frame on this computer. */
export function sendItemCanPreview(name: string): boolean {
  return !!name && !LINK.test(name) && !AUDIO.test(name);
}

/** Local thumbnail frame URL for one file in an active FileSend on this computer. */
export function sendItemFrameUrl(sendId: string, index: number, w = 480): string | undefined {
  if (typeof localApi !== "function") return undefined;
  const cx = localApi();
  if (!cx) return undefined;
  const path = `/devices/sends/${encodeURIComponent(sendId)}/items/${index}/frame`;
  if (typeof cx.fileUrl === "function") return cx.fileUrl(path, { w });
  if (typeof cx.url !== "function") return undefined;
  const params = new URLSearchParams();
  if (cx.token) params.set("token", cx.token);
  params.set("w", String(w));
  return `${cx.url(path)}?${params}`;
}

/** Ordered local thumbnail URLs for a project's active sends (videos before stills, skipping audio and links). */
export function sendPosterUrls(sends: FileSend[] | undefined, w = 480): string[] {
  if (!sends?.length) return [];
  const videos: string[] = [];
  const images: string[] = [];
  for (const send of sends) {
    // Only outbound files have a local thumbnail before they arrive in the project.
    if (send.source) continue;
    if (send.items?.length) {
      send.items.forEach((item, index) => {
        if (!sendItemCanPreview(item.name)) return;
        const url = sendItemFrameUrl(send.id, index, w);
        if (url) (IMAGE.test(item.name) ? images : videos).push(url);
      });
    } else if (sendItemCanPreview(send.name)) {
      const index = Math.max(0, (send.file || 1) - 1);
      const url = sendItemFrameUrl(send.id, index, w);
      if (url) (IMAGE.test(send.name) ? images : videos).push(url);
    }
  }
  return [...videos, ...images];
}
