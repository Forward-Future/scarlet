import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Note } from "@scarlet/timeline";
import { clock, plural } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { useAgentAvailability } from "../../components/agent/AgentChip";
import { Icon } from "../../components/ui/primitives";
import { usePlayerStore } from "../../stores/player";

/** The open notes the editor left on each raw file, by file. */
export function notesByFile(notes: readonly Note[]): Map<string, Note[]> {
  const byFile = new Map<string, Note[]>();
  for (const note of notes) {
    if (!note.mediaId || note.state !== "open") continue;
    const list = byFile.get(note.mediaId);
    if (list) list.push(note);
    else byFile.set(note.mediaId, [note]);
  }
  for (const list of byFile.values()) list.sort((a, b) => a.time - b.time);
  return byFile;
}

const countNotes = (n: number) => n ? plural(n, "note") : "";

/**
 * Notes mode's heading over the player, as the other columns have theirs: its name, which says on hover what it means,
 * the file being watched and how many notes it has, and the way back to the edit (Esc too). Another file is opened
 * from Media.
 */
export function NotesModeHeader({ name, notes, onBack }: { name: string; notes: number; onBack(): void }) {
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
    <span className="notes-mode-file" title={name}>
      <span className="notes-mode-file-name">{name}</span>
      {notes ? <span className="notes-mode-count"> · {countNotes(notes)}</span> : null}
    </span>
    <button type="button" className="notes-mode-back" title="Back to your edit (Esc)" onClick={e => { blurOnPointerClick(e); onBack(); }}>
      <span className="rotate-180 inline-flex"><Icon name="chevron" size={12} /></span>Back to your edit<kbd>Esc</kbd>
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
        <span className="notes-banner-file" title={name}>
          <span className="notes-banner-file-name">Watching {name}</span>
          {notes.length ? <span className="notes-banner-file-count"> · {plural(notes.length, "note")}</span> : null}
        </span>
        <p>What you say or type is saved as a note on this file. Nothing gets edited now: Scarlet reads your notes when you ask for an edit.</p>
      </div>
    </div>
    <div ref={scroll} className="notes-list-scroll">
      {shown.length ? <ol className="notes-list-rows">
        {shown.map(note => <li key={note.id} className={note.id === hereId ? "is-here" : undefined}>
          <button type="button" className="notes-list-remove" aria-label={`Remove the note at ${clock(note.time)}`} title="Remove" onClick={e => { blurOnPointerClick(e); onRemove(note); }}>
            <Icon name="x" size={11} />
          </button>
          <button type="button" className="notes-list-row" title={`Go to ${clock(note.time)}`} onClick={e => { blurOnPointerClick(e); onSeek(note.time); }}>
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

export type NoteNoticeState =
  | { kind?: "saved"; note: Note; text: string; sending?: boolean; error?: string }
  | { kind: "sent"; time: number };

/**
 * Over the picture once a note is saved (or turned into an edit): where it was saved, and a direct button to send it
 * as an edit or jump back to your edit to watch Scarlet work on it.
 */
export function NoteSavedNotice({ saved, boxBusy, onEditInstead, onBackToEdit, onDone }: {
  saved: NoteNoticeState | undefined;
  boxBusy: boolean;
  onEditInstead(saved: { note: Note; text: string }): void;
  onBackToEdit?(): void;
  onDone(): void;
}) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!saved) return;
    setLeaving(false);
    if (saved.kind !== "sent" && (saved.sending || saved.error)) return;
    const fade = setTimeout(() => setLeaving(true), NOTE_SAVED_MS - 200);
    const done = setTimeout(onDone, NOTE_SAVED_MS);
    return () => { clearTimeout(fade); clearTimeout(done); };
  }, [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!saved) return null;
  if (saved.kind === "sent") {
    return <div className="note-saved-notice" role="status" data-leaving={leaving || undefined}>
      <Icon name="check" size={12} />
      <span className="note-saved-text">Sent to Scarlet at {clock(saved.time)}</span>
      {onBackToEdit && <><span className="note-saved-sep" aria-hidden="true">·</span>
        <button type="button" onClick={onBackToEdit}>Back to your edit</button></>}
    </div>;
  }
  return <div className="note-saved-notice" role="status" data-leaving={leaving || undefined}>
    <Icon name="check" size={12} />
    <span className="note-saved-text">Saved as a note at {clock(saved.note.time)}</span>
    <span className="note-saved-sep" aria-hidden="true">·</span>
    <EditNoteButton sending={saved.sending} boxBusy={boxBusy} onClick={() => onEditInstead(saved)} />
    {saved.error && <span className="note-saved-error" role="alert" title={saved.error}>{saved.error}</span>}
  </div>;
}

// Only a visible offer to edit a saved note needs to follow changes in model availability.
function EditNoteButton({ sending, boxBusy, onClick }: { sending?: boolean; boxBusy: boolean; onClick(): void }) {
  const needsBox = !useAgentAvailability("project").effective && boxBusy;
  return <button type="button" disabled={sending || needsBox} title={needsBox ? "Finish your current message first" : undefined}
    onClick={onClick}>Edit now instead</button>;
}
