import type { MediaAsset } from "@scarlet/timeline";

/** Review also works from a partial project catalog before the full media records arrive. */
export type VisualFile = Pick<MediaAsset, "id" | "kind" | "source"> & Partial<Pick<MediaAsset, "name">>;

const documentName = /(?:^|[^a-z])(?:screen[ _-]?(?:shot|capture)|paper|pdf|abstract|article|headline|tweet|post|chart|graph|diagram|infographic|table|slide|document)s?(?:[^a-z]|$)/i;
const photoName = /(?:^|[^a-z])(?:photo(?:graph)?|portrait|headshot)s?(?:[^a-z]|$)/i;

/**
 * A page capture and an illustrative photograph can both be image files with a source link.
 * Use the recorded capture and the asset's own description, never the editable review title.
 * Old projects can have only a link, or just the original filename for a local image.
 */
export function visualKind(file?: VisualFile): "graphic" | "broll" | "overlay" {
  if (file?.kind === "graphic") return "graphic";
  if (file?.kind === "video") return "broll";
  if (file?.kind !== "image") return "overlay";

  const { source, name = "" } = file;
  if (source?.capture || source?.region || documentName.test(name)) return "graphic";
  if (photoName.test(name)) return "broll";
  if (source) {
    // Use the path only. A query string can contain an unrelated page's title or URL.
    const path = source.url.replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/, 1)[0] ?? "";
    if (documentName.test(path) || /\/status(?:es)?\/\d+|\.(?:md|html?)$/i.test(path)) return "graphic";
    return "broll";
  }
  // Keep unrecognized local artwork (including logos) as an overlay.
  if (/(?:^|[^a-z])logo(?:[^a-z]|$)/i.test(name)) return "overlay";
  return /^(?:img|dsc)[_-]?\d+|\.(?:jpe?g|heic|heif|dng)$/i.test(name) ? "broll" : "overlay";
}
