import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { MediaAsset, Note } from "@scarlet/timeline";
import { clock, plural } from "../../lib/format";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { Icon } from "../../components/ui/primitives";
import { usePlayerStore } from "../../stores/player";

/** The edited video's place in the picker: the one choice that isn't a raw file. */
export const THE_VIDEO = "";

/** The open notes the editor left on each raw file, by file. */
export function notesByFile(notes: readonly Note[]): Map<string, Note[]> {
  const byFile = new Map<string, Note[]>();
  for (const note of notes) {
    if (!note.mediaId || note.state !== "open") continue;
    byFile.set(note.mediaId, [...byFile.get(note.mediaId) ?? [], note]);
  }
  for (const list of byFile.values()) list.sort((a, b) => a.time - b.time);
  return byFile;
}

const countNotes = (n: number) => n ? plural(n, "note") : "";

/**
 * What the player shows: the edited video, or one of the raw files to watch and leave notes on. The editor picks it;
 * Scarlet doesn't guess. Before the first edit, "The video" is the footage as it came in.
 */
export function ShowingPicker({ files, notes, value, hasCut, cutDuration, onChange }: {
  files: readonly MediaAsset[];
  notes: Map<string, Note[]>;
  value: string;
  hasCut: boolean;
  cutDuration: number;
  onChange(value: string): void;
}) {
  const shown = files.find(f => f.id === value);
  const shownNotes = shown ? countNotes(notes.get(shown.id)?.length ?? 0) : "";
  return <PreferenceSelect compact label="What the player shows" value={value} onChange={onChange}
    valueLabel={shown ? [shown.name, shownNotes].filter(Boolean).join(" · ") : "The video"}
    title={shown ? `${shown.name}: a raw file, in Notes mode` : "The video Scarlet is editing"}
    options={[
      { value: THE_VIDEO, label: "The video", detail: hasCut ? `Your edit · ${clock(cutDuration)}` : "Nothing edited yet" },
      ...files.map(f => ({ value: f.id, label: f.name, group: "Raw files",
        detail: [f.duration ? clock(f.duration) : undefined, countNotes(notes.get(f.id)?.length ?? 0)].filter(Boolean).join(" · ") || undefined })),
    ]} />;
}

/**
 * Notes mode's heading over the player, as the other columns have theirs: its name, which says on hover what it means,
 * the picker for what the player shows, and the way back to the video (Esc too).
 */
export function NotesModeHeader({ picker, onBack }: { picker: React.ReactNode; onBack(): void }) {
  const tip = useId();
  return <header className="notes-mode-head" data-tauri-drag-region="deep">
    <span className="notes-mode-title" tabIndex={0} aria-describedby={tip}>
      <Icon name="note" size={15} />Notes mode
      <span id={tip} role="tooltip" className="notes-mode-tip">
        <b>Notes mode</b>
        <span>What you say or type here is saved as a note on this file. Nothing gets edited now.</span>
        <span>Scarlet reads your notes when you ask for an edit.</span>
      </span>
    </span>
    {picker}
    <button type="button" className="notes-mode-back" title="Back to the video (Esc)" onClick={onBack}>
      <span className="rotate-180 inline-flex"><Icon name="chevron" size={12} /></span>Back to the video<kbd>Esc</kbd>
    </button>
  </header>;
}

/** Notes in the order they were written, as a chat's messages are, the newest last. */
const byWriting = (notes: readonly Note[]) => notes.map((note, i) => ({ note, i }))
  .sort((a, b) => (a.note.createdAt && b.note.createdAt ? a.note.createdAt.localeCompare(b.note.createdAt) : 0) || a.i - b.i)
  .map(({ note }) => note);

/**
 * Notes mode's left column, in place of the chat: a plain notice that this is Notes mode, then the notes on the open file
 * as the editor's bubbles from the foot up, the newest last, as a chat's are. A press on one goes to its moment; its ×
 * takes it off. The chat and the edits column come back with the video.
 */
export function NotesList({ name, notes, onSeek, onRemove }: {
  name: string;
  notes: readonly Note[];
  onSeek(time: number): void;
  onRemove(note: Note): void;
}) {
  const shown = byWriting(notes);
  // The note the playhead last passed is lit, as the transcript lights its sentence.
  const hereId = usePlayerStore(s => notes.findLast(n => n.time <= s.time + 0.05)?.id);
  // A new note lands at the foot, in view, as a sent message does.
  const scroll = useRef<HTMLDivElement>(null);
  const newest = shown.at(-1)?.id;
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [newest]);
  return <section className="notes-list" aria-label={`Notes on ${name}`}>
    <div className="notes-banner" role="note">
      <span className="notes-banner-icon" aria-hidden="true"><Icon name="note" size={16} /></span>
      <div className="notes-banner-text">
        <b>You’re in Notes mode</b>
        <span className="notes-banner-file" title={name}>Watching {name}{notes.length ? ` · ${plural(notes.length, "note")}` : ""}</span>
        <p>What you say or type is saved as a note on this file. Nothing gets edited now: Scarlet reads your notes when you ask for an edit.</p>
      </div>
    </div>
    <div ref={scroll} className="notes-list-scroll">
      {shown.length ? <ol className="notes-list-rows">
        {shown.map(note => <li key={note.id} className={note.id === hereId ? "is-here" : undefined}>
          <button type="button" className="notes-list-remove" aria-label={`Remove the note at ${clock(note.time)}`} title="Remove" onClick={() => onRemove(note)}>
            <Icon name="x" size={11} />
          </button>
          <button type="button" className="notes-list-row" title={`Go to ${clock(note.time)}`} onClick={() => onSeek(note.time)}>
            <span className="notes-list-time">{clock(note.time)}{note.end !== undefined && note.end > note.time ? `–${clock(note.end)}` : ""}</span>
            <span className="notes-list-text">{note.text}</span>
          </button>
        </li>)}
      </ol> : <p className="notes-list-empty">No notes on this file yet. Play it, and say or type what you notice.</p>}
    </div>
  </section>;
}

/** How long the word that a note was saved stays over the picture. */
export const NOTE_SAVED_MS = 4000;

/**
 * Over the picture once a note is saved: where it was saved, and a way to send those words as an edit instead, for
 * when an edit was meant.
 */
export function NoteSavedNotice({ saved, onEditInstead, onDone }: {
  saved: { note: Note; text: string } | undefined;
  onEditInstead(saved: { note: Note; text: string }): void;
  onDone(): void;
}) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!saved) return;
    setLeaving(false);
    const fade = setTimeout(() => setLeaving(true), NOTE_SAVED_MS - 200);
    const done = setTimeout(onDone, NOTE_SAVED_MS);
    return () => { clearTimeout(fade); clearTimeout(done); };
  }, [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!saved) return null;
  return <div className="note-saved-notice" role="status" data-leaving={leaving || undefined}>
    <Icon name="check" size={12} />Saved as a note at {clock(saved.note.time)}
    <span aria-hidden="true">·</span>
    <button type="button" onClick={() => onEditInstead(saved)}>Edit now instead</button>
  </div>;
}
