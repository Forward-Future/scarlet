import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SourceCacheStatus } from "@scarlet/shared";
import type { AudioStreamInfo, AudioTrackSelection, MediaAsset } from "@scarlet/timeline";
import { api, errorMessage, IS_DESKTOP } from "../lib/client";
import { failureReason } from "../lib/threads";
import { desktop } from "../lib/desktop";
import { ACCEPTED_MEDIA, canPreviewMedia, isPreparingMedia, MEDIA_FORMAT_HINT, MEDIA_FORMATS } from "../lib/upload";
import { clock, plural } from "../lib/format";
import { notesByFile } from "./simple/NotesMode";
import { isLink } from "../lib/pendingImports";
import { useProjectStore } from "../stores/project";
import { ImportTranscriptionNotice, TranscriptLine, useImportTranscription } from "../components/media/TranscriptionAction";
import { UploadList, type useUploader } from "../components/media/UploadDropzone";
import { ImportProgress, preparationStep } from "../components/media/ImportProgress";
import { MediaStatusLine } from "../components/media/MediaStatusLine";
import { cacheLabel, cachePercent, useSourceCaches } from "../components/media/sourceCaches";
import { useMediaProcessing } from "../components/media/useMediaProcessing";
import { PreferenceSelect } from "../components/ui/PreferenceSelect";
import { ConfirmDialog, EmptyState, Icon, InlineError } from "../components/ui/primitives";
import { ReportLink } from "../components/shell/ReportLink";

function Thumb({ m }: { m: MediaAsset }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [m.path, m.missing]);
  if (m.missing || m.kind === "audio" || failed) {
    return (
      <div className={`media-thumb media-glyph ${m.kind}${m.missing ? " opacity-50" : ""}`}><Icon name={m.kind === "audio" ? "audio" : m.kind === "video" ? "film" : "image"} size={20} /></div>
    );
  }
  return <img src={api.frameUrl(m.id, thumbTime(m), 320)} alt="" className="media-thumb object-cover bg-black" loading="lazy" onError={() => setFailed(true)} />;
}

/** The second a thumbnail shows: one second in, or the middle of a shorter clip. A still has only its first frame. */
function thumbTime(m: MediaAsset) {
  return m.duration ? Math.min(1, m.duration / 2) : 0;
}

/**
 * A file still being read, as the first of its row's jobs: the step it is on, then a bar and a percent, as its cache
 * and transcript are. The pause holds the read, and the job then says so in gray with no bar, as they do.
 */
function Reading({ m, paused }: { m: MediaAsset; paused: boolean }) {
  const { text, percent, held } = preparationStep(m, paused);
  if (held) return <MediaStatusLine name={m.name} status={{ text, tone: "idle" }} />;
  return <MediaStatusLine name={m.name} status={{ text: percent ? text : `${text}…`, tone: "busy" }}
    bar={{ label: `Preparation progress for ${m.name}`, fraction: m.preparation?.fraction, percent }} />;
}

/** A video's cache: under way or still to make, with a way to start or retry it. Once ready, it stays tucked away. */
function SourceCache({ cache, name, paused, onCache }: { cache?: SourceCacheStatus; name: string; paused: boolean; onCache(): void }) {
  const label = cacheLabel(cache, paused);
  if (!cache || !label) return null;
  if (cache.state === "ready") return <MediaStatusLine name={name} status={{ text: label.text, tone: "done" }} quiet />;
  const startable = !paused && (cache.state === "failed" || (cache.state === "uncached" && !cache.queued));
  const percent = cachePercent(cache);
  const caching = !paused && cache.state === "caching";
  return <MediaStatusLine name={name} status={caching ? { text: percent ? "Caching" : "Caching…", tone: "busy" } : label}
    bar={caching ? { label: `Caching ${name}`, fraction: cache.progress, percent } : undefined}>
    {startable && <button type="button" className="simple-link" onClick={onCache}>{cache.state === "failed" ? "Retry" : "Cache now"}</button>}
  </MediaStatusLine>;
}

function audioStreamDetail(stream: AudioStreamInfo): string | undefined {
  const parts: string[] = [];
  if (stream.title) parts.push(stream.title);
  else if (stream.language) parts.push(stream.language);
  if (stream.channels === 1) parts.push("mono");
  else if (stream.channels === 2) parts.push("stereo");
  else if (stream.channels) parts.push(`${stream.channels}ch`);
  return parts.length ? parts.join(" · ") : undefined;
}

/** Shown only on recordings with multiple audio tracks (e.g. OBS or multi-mic podcasts). */
function AudioTrackPicker({ media, onError }: { media: MediaAsset; onError(message: string): void }) {
  const streams = media.audioStreams;
  const [busy, setBusy] = useState(false);
  if (!streams || streams.length < 2) return null;
  const value: AudioTrackSelection = media.audioTrack ?? 0;
  const options: Array<{ value: AudioTrackSelection; label: string; detail?: string }> = [
    { value: "all", label: "All tracks (mixed)", detail: `${streams.length} tracks` },
    ...streams.map((s) => ({
      value: s.index,
      label: s.title ? `Track ${s.index + 1} — ${s.title}` : `Track ${s.index + 1}`,
      detail: audioStreamDetail(s),
    })),
  ];
  const change = async (next: AudioTrackSelection) => {
    setBusy(true);
    onError("");
    try {
      await useProjectStore.getState().setMediaAudioTrack(media.id, next);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-dim" onClick={e => e.stopPropagation()}>
      <span>Audio</span>
      <PreferenceSelect
        compact
        label={`Audio track for ${media.name}`}
        value={value}
        disabled={busy}
        options={options}
        onChange={(next) => void change(next)}
      />
    </div>
  );
}

const KIND_LABEL: Record<MediaAsset["kind"], string> = { video: "Video", audio: "Audio", image: "Image", graphic: "Graphic" };

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("button, a, input, select, [role='listbox'], [role='option']"));
}

export function MediaPage({ uploads, notesMode = false, openId, hasCut = false, cutDuration = 0, onBackToEdit, headerSlot, inDrawer = false, onPlay }: {
  uploads: ReturnType<typeof useUploader>;
  /** In the three-column layout, clicking a raw file opens it in Notes mode and Your edit sits at the top. */
  notesMode?: boolean;
  /** The file open in Notes mode now: its row highlights and says Watching. */
  openId?: string;
  hasCut?: boolean;
  cutDuration?: number;
  onBackToEdit?(): void;
  /** Drawer header slot where Add files and Pause/Resume sit beside Close. */
  headerSlot?: HTMLElement | null;
  inDrawer?: boolean;
  onPlay(id: string): void;
}) {
  const current = useProjectStore((s) => s.current);
  // Media leaves out the note that transcription runs on this computer; the OpenAI and off notices stay.
  const importTranscription = useImportTranscription();
  const { available: transcriptionAvailable, notice: importNotice, local } = importTranscription;
  const notice = local ? "" : importNotice;
  const [pickerError, setPickerError] = useState("");
  // The unreadable file the editor is asked about before it is taken out.
  const [removal, setRemoval] = useState<MediaAsset | null>(null);
  const { items, start, startPaths, localImport, dismiss } = uploads;
  const [picking, setPicking] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // A file being copied in holds the picker until it is in. A link can download for minutes, and more files can wait behind it.
  const adding = picking || (!!localImport && !isLink(localImport.path));
  const caches = useSourceCaches();
  const [cacheError, setCacheError] = useState("");
  const [relinkingId, setRelinkingId] = useState<string | null>(null);
  const [relinkError, setRelinkError] = useState("");
  const processing = useMediaProcessing();
  if (!current) return null;
  const paused = !!current.project.mediaPaused;
  const locateFile = async (m: MediaAsset) => {
    if (!IS_DESKTOP) return;
    // One line shows the first of these errors, so an older one would stand in front of why this file couldn't be located.
    setPickerError("");
    setCacheError("");
    setRelinkError("");
    setRelinkingId(m.id);
    try {
      const picked = await desktop.pickFile(`Locate ${m.name}`);
      if (!picked) return;
      await useProjectStore.getState().relinkMedia(m.id, picked);
    } catch (e) {
      setRelinkError(errorMessage(e));
    } finally {
      setRelinkingId(null);
    }
  };
  const addFiles = async () => {
    if (!IS_DESKTOP) {
      fileInput.current?.click();
      return;
    }
    setPickerError("");
    setPicking(true);
    try {
      const paths = await desktop.pickFiles();
      // The files are queued once handed over, so the picker is free again: waiting for them to be in would hold it for
      // as long as a link downloading ahead of them.
      if (paths.length) void startPaths(paths, { expand: false });
    } catch (e) {
      setPickerError(errorMessage(e));
    } finally {
      setPicking(false);
    }
  };
  const { media } = current;
  const notes = notesMode ? notesByFile(current.notes) : undefined;
  // Video and sound files are the ones to watch and leave notes on, once they can play.
  const notable = (m: MediaAsset) => notesMode && (m.kind === "video" || m.kind === "audio") && canPreviewMedia(m) && !m.missing && m.status !== "failed";
  const clips = media.filter(m => m.kind === "video" || m.kind === "audio");
  const stills = media.filter(m => m.kind !== "video" && m.kind !== "audio");
  const watchingEdit = !openId;
  const editSummary = hasCut ? clock(cutDuration) : "Nothing edited yet";

  const headerControls = (processing.available || media.length > 0) ? (
    <>
      {processing.available && <button type="button" className="btn-quiet aria-disabled:opacity-60" aria-disabled={processing.busy}
        title={processing.description} onClick={() => void processing.toggle()}>
        <Icon name={processing.icon} size={12} />{processing.label}
      </button>}
      {media.length > 0 && <button type="button" className="btn-ghost media-header-add" aria-describedby="media-file-types" disabled={adding} onClick={addFiles}>
        <Icon name="upload" size={12} /> Add files
      </button>}
    </>
  ) : null;

  const renderRow = (m: MediaAsset) => {
    const isOpen = m.id === openId;
    const noteCount = notes?.get(m.id)?.length ?? 0;
    const canOpen = canPreviewMedia(m);
    const canTakeNotes = notable(m);
    const rowClickable = canOpen && !isOpen;
    return (
      <li key={m.id} className={`media-row${rowClickable ? " is-clickable" : ""}${isOpen ? " is-watching" : ""}`}
        onClick={e => { if (rowClickable && !isInteractiveTarget(e.target)) onPlay(m.id); }}>
        {canOpen ? (
          <button type="button" className="media-thumb-button" aria-label={`Preview source ${m.name}`}
            title={canTakeNotes ? "Watch and take notes" : "Preview source"} onClick={() => { if (!isOpen) onPlay(m.id); }}>
            <Thumb m={m} />
            {!isOpen && <span className="media-thumb-play"><Icon name="play" size={13} /></span>}
          </button>
        ) : <Thumb m={m} />}
        <div className="media-file">
          <div className="media-name font-medium truncate" title={m.name}>{m.name}</div>
          <div className="media-subrow">
            <div className="media-meta">
              {m.missing ? (
                <span className="text-warn" title={m.path}>File missing</span>
              ) : m.status === "failed" ? (
                <><span className="text-bad">{m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}{failureReason(m.error) ? `: ${failureReason(m.error)}` : ""}</span>
                <ReportLink className="simple-link ml-2" about={`${m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}${m.error ? `: ${m.error}` : ""}`} /></>
              ) : (
                // A length reads as the player and History write it: 0:20, 1:02:07.
                <>
                  <span className="media-time">{m.duration ? clock(m.duration) : m.width && m.height ? `${m.width}×${m.height}` : KIND_LABEL[m.kind]}</span>
                  {m.storage === "linked" && <><span className="media-dot-sep">·</span><span className="text-dim" title={m.path}>Linked</span></>}
                  {noteCount > 0 && <><span className="media-dot-sep">·</span><span className="media-note-count">{plural(noteCount, "note")}</span></>}
                </>
              )}
            </div>
            {!m.missing && (
              <div className="media-jobs" onClick={e => e.stopPropagation()}>
                {isPreparingMedia(m) && <Reading m={m} paused={paused} />}
                <SourceCache cache={caches.caches.get(m.id)} name={m.name} paused={paused}
                  onCache={() => { setCacheError(""); caches.start(m.id).catch(e => setCacheError(errorMessage(e))); }} />
                {/* A file with no audio track has nothing to transcribe. */}
                {(m.kind === "video" || m.kind === "audio") && m.hasAudio !== false && (
                  <TranscriptLine asset={m} available={transcriptionAvailable} cloud={local === false} quietDone />
                )}
              </div>
            )}
          </div>
          {!m.missing && m.status !== "failed" && <AudioTrackPicker media={m} onError={setCacheError} />}
        </div>
        {m.missing ? (
          IS_DESKTOP ? (
            <button type="button" className="btn-ghost media-row-end" disabled={relinkingId === m.id}
              onClick={e => { e.stopPropagation(); void locateFile(m); }}>
              {relinkingId === m.id ? "Locating…" : "Locate file…"}
            </button>
          ) : null
        ) : m.status === "failed" ? (
          /* A file Scarlet couldn't read ends in a small ×, named on hover, that asks before taking it out of the project. */
          <button type="button" className="edit-card-icon media-remove" aria-label={`Remove ${m.name}`} title="Remove"
            onClick={e => { e.stopPropagation(); setRemoval(m); }}><Icon name="x" size={12} /></button>
        ) : canTakeNotes ? (
          <div className="media-row-end">
            {isOpen ? (
              <span className="media-pill-watching" aria-current="true"><Icon name="note" size={12} />Watching</span>
            ) : (
              <button type="button" className="media-open" aria-label={`Take notes on ${m.name}`} title="Watch this file and take notes for Scarlet"
                onClick={() => onPlay(m.id)}><Icon name="note" size={12} />Take notes</button>
            )}
          </div>
        ) : canOpen ? (
          <div className="media-row-end"><span className="media-quiet-hint" aria-hidden="true">Preview</span></div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="media-view">
      {inDrawer ? (headerSlot && headerControls ? createPortal(headerControls, headerSlot) : null) : (
        headerControls && <div className="mb-2 flex flex-wrap items-center justify-end gap-2">{headerControls}</div>
      )}
      <input ref={fileInput} type="file" multiple accept={ACCEPTED_MEDIA} hidden onChange={(e) => {
        if (e.target.files?.length) start(e.target.files);
        e.target.value = "";
      }} />
      <p id="media-file-types" className="sr-only">{MEDIA_FORMAT_HINT}</p>
      {notice && <ImportTranscriptionNotice policy={importTranscription} />}
      {localImport && (
        <div className="card mb-3 px-3 py-2.5">
          <ImportProgress localImport={localImport} />
        </div>
      )}
      <InlineError>{processing.error || pickerError || cacheError || relinkError}</InlineError>
      <UploadList items={items} onDismiss={dismiss} />
      {media.length === 0 ? (
        !localImport && <EmptyState title="No media yet" body={`Drop files here (${MEDIA_FORMATS}), or add footage later.`} action={
          <button type="button" className="btn-primary" aria-describedby="media-file-types" disabled={adding} onClick={addFiles}>
            <Icon name="upload" /> Choose files
          </button>
        } />
      ) : (
        <div className="media-sections">
          {notesMode && onBackToEdit && (
            <button type="button" className={`media-row media-edit-row${watchingEdit ? " is-active-edit" : " is-clickable"}`}
              aria-current={watchingEdit ? "true" : undefined}
              onClick={() => { if (!watchingEdit) onBackToEdit(); }}>
              <div className="media-thumb media-glyph"><Icon name="film" size={18} /></div>
              <div className="media-file">
                <div className="media-name font-medium">Your edit</div>
                <div className="media-meta"><span className="media-time">{editSummary}</span></div>
              </div>
              <div className="media-row-end">
                {watchingEdit
                  ? <span className="media-watching-chip">Watching</span>
                  : <span className="media-return-action"><span className="rotate-180 inline-flex"><Icon name="chevron" size={11} /></span>Back to your edit</span>}
              </div>
            </button>
          )}
          {clips.length > 0 && (
            <section className="media-section">
              <header className="media-section-head"><span>Raw files</span><span className="media-section-count">{clips.length}</span></header>
              <ul className="media-list">{clips.map(renderRow)}</ul>
            </section>
          )}
          {stills.length > 0 && (
            <section className="media-section">
              <header className="media-section-head"><span>Images</span><span className="media-section-count">{stills.length}</span></header>
              <ul className="media-list">{stills.map(renderRow)}</ul>
            </section>
          )}
        </div>
      )}
      {/* The project's copy is deleted with it, so it asks first, as every press that deletes does. The dialog says why the engine wouldn't. */}
      {removal && <ConfirmDialog open danger onClose={() => setRemoval(null)} title={`Remove “${removal.name}”?`} confirmLabel="Remove"
        body={removal.storage === "linked"
          ? "Scarlet removes this file from the project. Your original file on disk will not be deleted."
          : "Scarlet deletes the project's copy of this file. This cannot be undone."}
        onConfirm={() => useProjectStore.getState().removeMedia(removal.id)} />}
    </div>
  );
}
