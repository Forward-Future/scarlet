import { useEffect, useMemo, useRef, useState } from "react";
import type { GooglePhotosItem, GooglePhotosSession } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { connectors, googlePhotos } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { plural } from "../../lib/format";
import { requireVideoTools } from "../../lib/videoTools";
import { InlineError, Modal, Spinner } from "../ui/primitives";
import { GooglePhotosConnection } from "./DriveConnection";

/** A selection started outside Media can appear while the drawer stays open. Never open it automatically. */
export function useGooglePhotosPicker(projectId?: string) {
  const [access, setAccess] = useState<{ projectId: string; connected: boolean; session?: GooglePhotosSession }>();
  const [openProject, setOpenProject] = useState<string>();
  const open = !!projectId && openProject === projectId;
  useEffect(() => {
    if (!projectId || open) return;
    let live = true;
    let checking = false;
    const check = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const status = await connectors(null, "google-photos").status();
        if (!live) return;
        if (!status.configured && !status.connected) {
          setAccess(undefined);
          return;
        }
        const session = status.connected ? (await googlePhotos(projectId).current()).session : null;
        if (live) setAccess({ projectId, connected: status.connected, session: session ?? undefined });
      } catch {
        // A temporarily unavailable connector must not block ordinary file imports.
      } finally {
        checking = false;
      }
    };
    void check();
    window.addEventListener("focus", check);
    const timer = window.setInterval(check, 15_000);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
      window.clearInterval(timer);
    };
  }, [projectId, open]);
  const available = !!projectId && access?.projectId === projectId;
  return {
    available, open, session: available ? access.session : undefined, connected: available && access.connected,
    show: () => setOpenProject(projectId),
    close: (finished?: boolean) => {
      if (finished && projectId) setAccess({ projectId, connected: true });
      setOpenProject(undefined);
    },
  };
}

function eligible(file: GooglePhotosItem) {
  return file.ready && !file.alreadyImported;
}

function details(file: GooglePhotosItem) {
  const date = new Date(file.createdAt);
  return [
    file.kind === "video" ? "Google Photos transcode" : "Photo",
    !Number.isNaN(date.getTime()) && date.toLocaleDateString(),
    file.width && file.height && `${file.width}×${file.height}`,
    file.alreadyImported ? "Already imported" : !file.ready && "Still processing",
  ].filter(Boolean).join(" · ");
}

async function openPicker(uri: string) {
  const url = new URL(uri);
  if (url.origin !== "https://photos.google.com" || url.username || url.password || !url.pathname.startsWith("/picker/")) {
    throw new Error("Couldn’t open Google Photos.");
  }
  await desktop.openUrl(url.href);
}

export function GooglePhotosPicker({ projectId, projectName, session: initial, startOnOpen, onClose }: {
  projectId: string; projectName?: string; session?: GooglePhotosSession; startOnOpen?: boolean; onClose(finished?: boolean): void;
}) {
  const photos = useMemo(() => googlePhotos(projectId), [projectId]);
  const [connected, setConnected] = useState(!!startOnOpen);
  const [session, setSession] = useState(initial);
  const [files, setFiles] = useState<GooglePhotosItem[]>();
  const [checkedIds, setCheckedIds] = useState<Set<string>>();
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const selected = files?.filter(file => eligible(file) && checkedIds?.has(file.id)) ?? [];
  const mounted = useRef(false);
  const started = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!session) return;
    let live = true;
    let timer: number;
    const check = async () => {
      try {
        const result = await photos.selection(session.sessionId);
        if (!live) return;
        if (result.pending) timer = window.setTimeout(check, result.pollAfterMs);
        else {
          setFiles(result.files);
          // A refresh must preserve the editor’s choices, even when more videos are ready.
          setCheckedIds(ids => ids ?? new Set(result.files.filter(eligible).map(file => file.id)));
        }
      } catch (e) {
        if (live) setError(errorMessage(e));
      } finally {
        if (live) setChecking(false);
      }
    };
    timer = window.setTimeout(check, retry ? 0 : session.pollAfterMs);
    return () => { live = false; window.clearTimeout(timer); };
  }, [photos, session, retry]);

  const checkAgain = () => {
    setError("");
    setChecking(true);
    setRetry(n => n + 1);
  };
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const choose = () => void act(async () => {
    const next = session ?? await photos.start();
    if (!mounted.current) return;
    setSession(next);
    if (!session && next.resumed) return;
    if (session && error) checkAgain();
    await openPicker(next.pickerUri);
  });
  useEffect(() => {
    if (!startOnOpen || session || started.current) return;
    started.current = true;
    choose();
  }, [session, startOnOpen]);
  const cancel = () => void act(async () => {
    if (session) await photos.cancel(session.sessionId);
    if (mounted.current) onClose(true);
  });
  const submit = () => void act(async () => {
    if (!session || !selected.length || (selected.some(file => file.kind === "video") && !await requireVideoTools())) return;
    if (!mounted.current) return;
    await photos.importFiles(session.sessionId, selected.map(file => file.id));
    if (mounted.current) onClose(true);
  });

  return <Modal open width={510} title="Google Photos" onClose={() => { if (!busy) onClose(); }} footer={session && <>
    <button type="button" className="btn-ghost" disabled={busy} onClick={cancel}>Cancel selection</button>
    {files && <button type="button" className="btn-primary" disabled={busy || checking || !selected.length} onClick={submit}>
      {busy && <Spinner className="size-3" />}{selected.length ? `Add ${plural(selected.length, "file")}` : "Add files"}
    </button>}
  </>}>
    {projectName && <p className="mb-3 break-words text-xs text-muted">Add to {projectName}</p>}
    {!session ? connected ? <div className="space-y-3">
      <p className="text-muted">Choose photos and videos in your browser. You’ll review them here before Scarlet downloads anything.</p>
      <button type="button" className="btn-primary" disabled={busy} onClick={choose}>{busy ? "Opening Google Photos…" : "Choose from Google Photos"}</button>
    </div> : <GooglePhotosConnection onConnected={() => setConnected(true)} />
      : !files ? <div className="space-y-3">
        <p className="text-muted" role="status">{!error && <Spinner className="size-3.5 mr-2" />}
          Choose photos and videos in your browser, then return here to review them.</p>
        <button type="button" className="btn-ghost" disabled={busy} onClick={choose}>Open Google Photos</button>
        {error && <button type="button" className="btn-quiet ml-2" disabled={busy} onClick={checkAgain}>Check again</button>}
      </div> : files.length ? <div className="space-y-3">
        <p className="text-xs text-muted">Scarlet downloads only the files you check. Google Photos provides transcoded videos. Sizes and durations are available after download.</p>
        <div className="remote-library-picker is-modal">
          {files.some(file => !file.ready && !file.alreadyImported) && <div className="remote-library-head">
            <span>Some videos are still processing.</span>
            <button type="button" className="btn-quiet" disabled={busy || checking} onClick={checkAgain}>
              {checking ? "Checking…" : "Check again"}
            </button>
          </div>}
          <ul className="remote-video-list" aria-label="Google Photos files">
            {files.map(file => {
              const checked = eligible(file) && !!checkedIds?.has(file.id);
              const info = details(file);
              return <li key={file.id} className={`remote-video-row${checked ? " is-selected" : ""}${eligible(file) ? "" : " is-existing"}`}>
                <label>
                  <input type="checkbox" checked={checked} disabled={busy || !eligible(file)}
                    onChange={() => setCheckedIds(ids => {
                      const next = new Set(ids);
                      if (checked) next.delete(file.id);
                      else next.add(file.id);
                      return next;
                    })} />
                  <span className="remote-video-info">
                    <span className="remote-video-name" title={file.name}>{file.name}</span>
                    <span className="remote-video-sub" title={info}>{info}</span>
                  </span>
                </label>
              </li>;
            })}
          </ul>
        </div>
      </div> : <p className="text-muted">No photos or videos were selected.</p>}
    <InlineError>{error}</InlineError>
  </Modal>;
}
