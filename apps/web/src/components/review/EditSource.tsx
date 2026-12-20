import { useState } from "react";
import { clipRange, type MediaAsset, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { clockRange } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { Icon } from "../ui/primitives";

/**
 * Where the picture an edit laid over the video came from on the web: of the files with a source laid over the
 * picture in the edit's stretch, the one that covers most of it. None for an edit that laid nothing over it.
 */
export function editSource(edit: Pick<ThreadEdit, "kind" | "range"> | undefined, timeline: Timeline | undefined, media: readonly MediaAsset[]) {
  if (!edit || !["broll", "overlay", "graphic"].includes(edit.kind ?? "") || !timeline) return;
  // The bottom video track carries the picture; clips on any track above it are laid over it.
  const base = timeline.tracks.find(t => t.kind === "video")?.id;
  let best: { file: MediaAsset; overlap: number } | undefined;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.id === base) continue;
    for (const clip of track.clips) {
      const file = clip.kind === "media" ? media.find(m => m.id === clip.mediaId) : undefined;
      if (!file?.source) continue;
      let at: TimeRange;
      try { at = clipRange(clip); } catch { continue; }
      const overlap = Math.min(at.end, edit.range.end) - Math.max(at.start, edit.range.start);
      if (overlap > 0 && (!best || overlap > best.overlap)) best = { file, overlap };
    }
  }
  return best?.file;
}

/** A file an edit used from the web, with the name its clip has in the video. */
export interface UsedSource { file: MediaAsset; name: string }

/**
 * The sounds from the web an edit placed, in the order they play: `clipIds` are the clips it touched and `added` those
 * it put in. An edit to a sound's level or fades is about that sound too; any other edit that only moved one along, as
 * a cut moves the music under it, is not.
 */
export function editSounds(edit: Pick<ThreadEdit, "kind"> | undefined, clipIds: readonly string[], added: ReadonlySet<string>,
  timeline: Timeline | undefined, media: readonly MediaAsset[]): UsedSource[] {
  if (!edit || !timeline || !clipIds.length) return [];
  const ofSound = edit.kind === "audio" || edit.kind === "dip";
  const used = new Map<string, UsedSource & { at: number }>();
  for (const track of timeline.tracks) {
    if (track.kind !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || !clipIds.includes(clip.id) || !(ofSound || added.has(clip.id))) continue;
      const file = media.find(m => m.id === clip.mediaId);
      if (!file?.source) continue;
      const at = clip.timelineIn, had = used.get(file.id);
      if (!had || at < had.at) used.set(file.id, { file, name: clip.label?.trim() || file.name, at });
    }
  }
  return [...used.values()].sort((a, b) => a.at - b.at).map(({ file, name }) => ({ file, name }));
}

/** The icon on the card that opens where the edit's picture or sound came from, as the transcript icon opens a cut's words. */
export function SourceLink({ open, toggle }: { open: boolean; toggle(): void }) {
  const name = open ? "Hide source" : "Show source";
  return <button type="button" className="edit-card-icon edit-card-source" data-log-control="toggle-source" aria-label={name} title={name}
    aria-expanded={open} onClick={e => { blurOnPointerClick(e); toggle(); }}><Icon name="link" size={14} /></button>;
}

const capturedOn = (at: string | undefined) => {
  const date = at ? new Date(at) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : undefined;
};

/**
 * The card's second row for B-roll and sounds from the web, a line for each file. A picture has the page as Scarlet
 * captured it, with the part in the video lit, its address, which opens the page, and when it was captured. A clip of a
 * video on the web has a picture from the clip there, and says which part of that video it is. A sound has its page's
 * address, when it was downloaded and its license, after its name when the edit used several files.
 */
export function SourceRow({ sources }: { sources: readonly UsedSource[] }) {
  return <div className="thread-passage edit-sources">
    {sources.map(({ file, name }) => <SourceLine key={file.id} file={file} name={sources.length > 1 ? name : undefined} />)}
  </div>;
}

function SourceLine({ file, name }: { file: MediaAsset; name: string | undefined }) {
  const source = file.source!;
  const [pictured, setPictured] = useState(!!source.capture);
  const [error, setError] = useState<string>();
  const on = capturedOn(source.capturedAt);
  const region = source.region;
  const clip = source.clip && source.clip.end > source.clip.start ? source.clip : undefined;
  const opens = /^https:\/\//i.test(source.url);
  const open = () => void desktop.openUrl(source.url).then(() => setError(undefined), () => setError("Couldn’t open the page."));
  return <div className="edit-source">
    {pictured && <span className="edit-source-capture">
      <img src={api.fileUrl(`/media/${encodeURIComponent(file.id)}/source-capture`)} alt="" onError={() => setPictured(false)} />
      {region && <i aria-hidden="true" style={{ left: `${region.left * 100}%`, top: `${region.top * 100}%`,
        width: `${(region.right - region.left) * 100}%`, height: `${(region.bottom - region.top) * 100}%` }} />}
    </span>}
    <span className="edit-source-text">
      {name && <span className="edit-source-name">{name}</span>}
      {opens ? <button type="button" className="simple-link edit-source-url" title="Open the page" onClick={open}>{source.url}</button>
        : <span className="edit-source-url">{source.url}</span>}
      {(on || pictured || clip || source.license) && <span className="edit-source-said">
        {[on && `${file.kind === "audio" ? "Downloaded" : "Captured"} ${on}.`, clip ? `Taken from ${clockRange(clip.start, clip.end)}.` : pictured && region && "The lit part is what’s in the video.",
          source.license && `License: ${source.license}.`].filter(Boolean).join(" ")}</span>}
      {error && <span className="simple-error" role="alert">{error}</span>}
    </span>
  </div>;
}
