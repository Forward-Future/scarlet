import type { ImmichConnection, ImmichItem, ImmichReview, ProjectSummary } from "@scarlet/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { errorMessage, localRequest } from "../../lib/client";
import { visibleName } from "../../lib/fileName";
import { clock, fmtBytes, plural } from "../../lib/format";
import { requireVideoTools } from "../../lib/videoTools";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { DialogSurface, Field, Icon, InlineError, Modal, Spinner } from "../ui/primitives";
import { ImmichThumbnail } from "./ImmichPreview";
import { ImmichViews, type ImmichMode } from "./ImmichViews";
import "./ImmichPicker.css";

type Status = { connection: ImmichConnection | null };
type Choice = { album: string; snapshotId: string; video: ImmichItem };
type Result = { status: "added" | "existing" | "unavailable"; reason?: string };
type Project = Pick<ProjectSummary, "id" | "name" | "archived">;
const modes = { grid: "Gallery", viewer: "Viewer", table: "Table" } as const;
const filters = { all: "All videos", ready: "Ready to link", favorite: "Favorites", existing: "In project", unavailable: "Unavailable" } as const;
const bytes = (videos: ImmichItem[]) => videos.reduce((sum, video) => sum + (video.size ?? 0), 0);
const duration = (videos: ImmichItem[]) => videos.every(v => v.durationMs != null)
  ? " · " + clock(videos.reduce((sum, video) => sum + video.durationMs!, 0) / 1000) : "";

function ImmichMark() {
  return <svg width="23" height="23" viewBox="0 0 100 100" aria-hidden>
    {["#f54c52", "#fc9c38", "#ffca28", "#19ad7c", "#4088fa", "#9a57dc"].map((fill, i) =>
      <path fill={fill} key={fill} transform={`rotate(${60 * i} 50 50)`} d="M47 48C29 39 22 17 33 8Q46 -3 60 7C69 15 61 36 47 48Z" />)}
  </svg>;
}

function useOperation() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setBusy("");
  }, []);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  const run = useCallback(async (label: string, work: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(label);
    setError("");
    try { await work(controller.signal); }
    catch (e) { if (!controller.signal.aborted) setError(errorMessage(e)); }
    finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy("");
      }
    }
  }, []);
  return { busy, setBusy, error, setError, run, cancel };
}

async function post<T>(action: string, data: object, signal: AbortSignal) {
  const result = await localRequest<T>("POST", "/immich/" + action, data, { signal, cache: "no-store" });
  signal.throwIfAborted();
  return result;
}

export function ImmichConnectionCard({ returnTo }: { returnTo?: string | null }) {
  const [connection, setConnection] = useState<ImmichConnection | null>();
  const [open, setOpen] = useState(false);
  const { busy, error, run, cancel, setError } = useOperation();
  const form = useId();
  const status = useCallback(() => run("Checking connection…", async signal => {
    const result = await localRequest<Status>("GET", "/immich/status", undefined, { signal, cache: "no-store" });
    if (!signal.aborted) setConnection(result.connection);
  }), [run]);
  useEffect(() => { void status(); }, [status]);

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const key = fields.namedItem("apiKey") as HTMLInputElement;
    const apiKey = key.value.trim();
    key.value = "";
    const serverUrl = (fields.namedItem("serverUrl") as HTMLInputElement).value.trim();
    void run("Connecting…", async signal => {
      const result = await post<Status>("connect", { serverUrl, apiKey }, signal);
      setConnection(result.connection);
    });
  }
  function disconnect() {
    if (!connection) return;
    void run("Disconnecting…", async signal => {
      await post("disconnect", { sessionId: connection.sessionId }, signal);
      setConnection(null);
    });
  }
  function close() {
    cancel();
    setError("");
    setOpen(false);
  }
  return <section className="card space-y-4 p-5" aria-label="Immich" data-log-private>
    <div className="flex items-center gap-3 flex-wrap">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        <span className="transcription-glyph"><ImmichMark /></span>
        <div className="min-w-0">
          <h2>Immich</h2>
          <p className="leading-5 text-muted break-words">{connection ? connection.origin + " · Read-only access on this computer"
            : "Browse albums and link videos from a mounted network drive. Originals stay in place."}</p>
        </div>
      </div>
      {connection && <button className="btn-quiet" disabled={!!busy} onClick={disconnect}
        title="Forget this connection. Videos in your projects stay linked.">Disconnect</button>}
      {connection === undefined ? busy ? <Spinner /> : <button className="btn-ghost" onClick={status}>Try again</button>
        : <button className="btn-ghost" disabled={!!busy} onClick={() => { setError(""); setOpen(true); }}>
          {connection ? "Browse albums" : "Connect"}
        </button>}
    </div>
    {!open && <InlineError>{error}</InlineError>}
    {open && (connection ? <ImmichPicker connection={connection} returnTo={returnTo} onClose={close} /> :
      <Modal open onClose={close} title="Connect Immich" width={478} footer={<>
        <button className="btn-ghost" onClick={close}>Cancel</button>
        <button className="btn-primary" type="submit" form={form} disabled={!!busy}>{busy || "Connect"}</button>
      </>}>
        <form id={form} onSubmit={connect} autoComplete="off" method="post">
          <Field label="Server URL" htmlFor={form + "-url"}>
            <input id={form + "-url"} name="serverUrl" className="field" placeholder="https://photos.example.com" type="url" required spellCheck={false} disabled={!!busy} />
          </Field>
          <Field label="Read-only API key" htmlFor={form + "-key"} hint="Use album.read and asset.read. Add asset.view for previews.">
            <input id={form + "-key"} name="apiKey" type="password" className="field" autoComplete="off" required disabled={!!busy} />
          </Field>
          <p className="text-[13px] text-muted">Scarlet keeps your key in memory on this computer until you disconnect or quit. Use an Immich 3.2 or newer account with access to the albums you want to browse.</p>
          <InlineError>{error}</InlineError>
        </form>
      </Modal>)}
  </section>;
}

function unchanged(previous: Choice | undefined, video: ImmichItem) {
  return previous && video.status === "ready" && video.revision && video.revision === previous.video.revision &&
    previous.video.size === video.size && previous.video.name === video.name;
}

function removeExpired(choices: Map<string, Choice>, review: ImmichReview) {
  if (!review.expired?.length) return;
  const expired = new Set(review.expired);
  for (const [id, choice] of choices) if (expired.has(choice.snapshotId)) choices.delete(id);
}

function startingMode(): ImmichMode {
  try {
    const cached = localStorage.getItem("scarlet.immichView");
    if (cached === "viewer" || cached === "table") return cached;
  } catch { /* The preference is optional. */ }
  return "grid";
}

function ImmichPicker({ connection, returnTo, onClose }: {
  connection: ImmichConnection; returnTo?: string | null; onClose(): void;
}) {
  const { albums, sessionId } = connection;
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [album, setAlbum] = useState(albums[0]?.id ?? "");
  const [review, setReview] = useState<ImmichReview>();
  const [choices, setChoices] = useState(new Map<string, Choice>());
  const [active, setActive] = useState<string>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<keyof typeof filters>("all");
  const [mode, setMode] = useState(startingMode);
  const [confirm, setConfirm] = useState(false);
  const [outcome, setOutcome] = useState("");
  const { busy, setBusy, error, run, cancel } = useOperation();

  const fetchAlbum = useCallback((albumId: string, project: string, signal: AbortSignal) =>
    post<ImmichReview>("album", { sessionId, albumId, projectId: project || undefined }, signal), [sessionId]);
  const start = useCallback(() => run("Loading albums…", async signal => {
    const { projects } = await localRequest<{ projects: Project[] }>("GET", "/projects", undefined, { signal });
    signal.throwIfAborted();
    const list = projects.filter(project => !project.archived);
    const current = returnTo && !/[?&]device=/.test(returnTo) && /^\/p\/([^/?#]+)/.exec(returnTo)?.[1];
    const project = list.find(item => item.id === current)?.id ?? list[0]?.id ?? "";
    setProjects(list);
    setProjectId(project);
    if (albums[0]) setReview(await fetchAlbum(albums[0].id, project, signal));
  }), [albums, fetchAlbum, returnTo, run]);
  useEffect(() => { void start(); }, [start]);

  function load(id: string, refresh = false) {
    if (!id) return;
    setAlbum(id);
    setReview(undefined);
    setActive(undefined);
    setQuery("");
    setFilter("all");
    setOutcome("");
    // Refreshing replaces this album's snapshot. Never silently reselect changed files.
    setChoices(previous => new Map([...previous].filter(([, choice]) => choice.album !== id)));
    void run("Checking originals…", async signal => {
      const next = await fetchAlbum(id, projectId, signal);
      setReview(next);
      const updated = new Map([...choices].filter(([, choice]) => choice.album !== id));
      for (const video of next.videos) {
        const previous = choices.get(video.id);
        if (!refresh && previous?.album === id && unchanged(previous, video)) {
          updated.set(video.id, { album: id, snapshotId: next.snapshotId, video });
        }
      }
      const before = updated.size;
      removeExpired(updated, next);
      setChoices(updated);
      if (updated.size < before) setOutcome("An older selection expired. Reopen its album to select those videos again.");
      else if (!refresh && updated.size < choices.size) setOutcome("Some selected originals changed or became unavailable. Review your selection.");
    });
  }
  function approve(mountId: string) {
    void run("Checking originals…", async signal => {
      const next = await post<ImmichReview>("approve", { sessionId, snapshotId: review!.snapshotId, mountId }, signal);
      setReview(next);
      setChoices(previous => new Map([...previous].filter(([, choice]) => choice.album !== album)));
    });
  }
  function changeProject(next: string) {
    if (next === projectId) return;
    setProjectId(next);
    setReview(undefined);
    setChoices(new Map());
    setOutcome("");
    if (!album) return;
    // The local engine checks duplicates independently for every project. Keep only unchanged choices.
    void run("Checking project…", async signal => {
      const updated = new Map<string, Choice>();
      const sources = [...new Set([...choices.values()].map(item => item.album).concat(album))];
      for (const id of sources) {
        const nextReview = await fetchAlbum(id, next, signal);
        if (id === album) setReview(nextReview);
        removeExpired(updated, nextReview);
        for (const video of nextReview.videos) {
          const previous = choices.get(video.id);
          if (previous?.album === id && unchanged(previous, video)) {
            updated.set(video.id, { album: id, snapshotId: nextReview.snapshotId, video });
          }
        }
      }
      setChoices(updated);
      const n = choices.size - updated.size;
      if (n) setOutcome(`${plural(n, "video")} skipped. Already linked, changed or unavailable in this project.`);
    });
  }
  function switchMode(next: ImmichMode) {
    setMode(next);
    try { localStorage.setItem("scarlet.immichView", next); } catch { /* Private window. */ }
  }

  const videos = review?.videos ?? [];
  const selected = useMemo(() => new Set(choices.keys()), [choices]);
  const selectedVideos = [...choices.values()].map(c => c.video);
  const total = bytes(selectedVideos);
  const project = projects.find(p => p.id === projectId);
  const title = visibleName(albums.find(a => a.id === album)?.name ?? "Albums");
  const subset = videos.filter(video => (filter === "all" || (filter === "favorite" ? video.favorite : video.status === filter)) &&
    video.name.toLowerCase().includes(query.trim().toLowerCase()));
  function select(ids: string[], add: boolean) {
    if (!review) return;
    const wanted = new Set(ids);
    const next = new Map(choices);
    if (add) {
      for (const video of videos) {
        if (wanted.has(video.id) && video.status === "ready") next.set(video.id, { album, snapshotId: review.snapshotId, video });
      }
    } else for (const id of ids) next.delete(id);
    setOutcome("");
    setChoices(next);
  }
  function link() {
    if (!project || !choices.size) return;
    void run("Checking video tools…", async signal => {
      if (!await requireVideoTools()) return;
      let added = 0, existing = 0, skipped = 0;
      const left = new Map(choices);
      for (const [assetId, choice] of choices) {
        signal.throwIfAborted();
        setBusy(`Checking video ${choices.size - left.size + 1} of ${choices.size}…`);
        const result = await post<Result>("import", { sessionId, projectId: project.id, snapshotId: choice.snapshotId, assetId }, signal);
        if (result.status === "added") added++;
        else if (result.status === "existing") existing++;
        else skipped++;
        left.delete(assetId);
        setChoices(new Map(left));
        setReview(prev => prev && { ...prev, videos: prev.videos.map(item => item.id !== assetId ? item :
          { ...item, status: result.status === "unavailable" ? "unavailable" : "existing", reason: result.reason }) });
      }
      const result = [`${plural(added, "video")} linked to ${visibleName(project.name)}`, existing && `${existing} already in project`, skipped && `${skipped} unavailable`].filter(Boolean);
      setOutcome(result.join(" · ") + ". Originals remain on the network drive.");
      setConfirm(false);
    });
  }
  function close() {
    cancel();
    onClose();
  }
  const destination = project ? <div className="im-destination"><span>Project</span>
    <PreferenceSelect label="Destination project" compact searchable={projects.length > 10} value={projectId}
      valueIcon={<Icon name="folder" />} options={projects.map(p => ({ value: p.id, label: visibleName(p.name) }))}
      disabled={!!busy} onChange={changeProject} /></div> : null;

  if (confirm) return <Modal open title="Review links" width={620} onClose={busy ? close : () => setConfirm(false)} footer={<>
    {busy && <span className="mr-auto text-muted text-xs" role="status">{busy}</span>}
    <button className="btn-ghost" onClick={busy ? close : () => setConfirm(false)}>{busy ? "Stop and close" : "Back"}</button>
    <button className="btn-primary" disabled={!!busy || !choices.size || !project} onClick={link}>
      <Icon name="link" /> Link {plural(choices.size, "video")}
    </button>
  </>}>
    <div className="im-review">
      {destination}
      {outcome && <p role="status">{outcome}</p>}
      <div className="im-review-list">
        {selectedVideos.map(video => <div key={video.id} className="im-review-item">
          <ImmichThumbnail sessionId={sessionId} id={video.id} className="im-thumb" />
          <div className="min-w-0 flex-1"><bdi className="block truncate">{visibleName(video.name)}</bdi>
            <div className="text-xs text-muted tnum">{video.duration}</div>
          </div>
          <span className="tnum text-muted">{fmtBytes(video.size!)}</span>
          <button type="button" className="btn-icon" disabled={!!busy} title="Remove from selection" aria-label={"Remove " + visibleName(video.name)} onClick={() => {
            const next = new Map(choices);
            next.delete(video.id);
            setChoices(next);
          }}><Icon name="x" /></button>
        </div>)}
      </div>
      <dl className="im-totals tnum">
        <div><dt>Selected footage</dt><dd>{plural(choices.size, "video")}{duration(selectedVideos)}</dd></div>
        <div><dt>Read from drive to verify</dt><dd>{fmtBytes(total)}</dd></div>
        <div><dt>Originals copied to this computer</dt><dd>0 B</dd></div>
      </dl>
      <p className="text-muted"><strong>Leave files in place.</strong> Keep the drive connected for editing and export. Previews and project data can use local space. Linking does not start cloud transcription.</p>
      <InlineError>{error}</InlineError>
    </div>
  </Modal>;

  return <DialogSurface onDismiss={close} focusSelf aria-label="Immich" data-log-private
    className="studio-dialog immich-window fixed inset-0 m-auto card text-fg shadow-2xl backdrop:bg-black/60">
    <div className="im-workspace">
      <aside className="im-rail">
        <h2><ImmichMark /> Immich</h2>
        <div className="im-albums">
          <h3>Albums</h3>
          {albums.map(item => <button key={item.id} onClick={() => load(item.id)} disabled={!!busy || album === item.id}
            aria-current={album === item.id ? "page" : undefined}>
            {item.thumbnailId ? <ImmichThumbnail id={item.thumbnailId} sessionId={sessionId} className="im-cover" /> : <Icon name="film" size={18} />}
            <bdi className="truncate">{visibleName(item.name)}</bdi>
          </button>)}
        </div>
        <div className="im-source"><Icon name="monitor" size={17} /><div className="min-w-0">
          <span className="block truncate">{connection.origin}</span><small>Read-only access</small>
        </div></div>
      </aside>

      <div className="im-content">
        <header className="im-toolbar">
          <div className="im-title">
            <h2 className="truncate">{title}</h2>
            {review && <p className="text-xs text-dim tnum">{plural(videos.length, "video")}{videos.length && videos.every(v => v.size) ? " · " + fmtBytes(bytes(videos)) : ""}</p>}
          </div>
          <div className="im-compact-albums">
            <PreferenceSelect compact label="Immich album" value={album} disabled={!!busy || !albums.length}
              searchable={albums.length > 10} onChange={load} options={albums.map(a => ({ value: a.id, label: visibleName(a.name) }))} />
          </div>
          <div className="im-modes" role="group" aria-label="Video view">
            {Object.entries(modes).map(([key, name]) => <button type="button" key={key} aria-pressed={mode === key}
              onClick={() => switchMode(key as ImmichMode)}>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
                {key === "grid" ? <path d="M1.5 1.5h5v5h-5zM9.5 1.5h5v5h-5zM1.5 9.5h5v5h-5zM9.5 9.5h5v5h-5z" />
                  : key === "viewer" ? <path d="M1.5 2h13v12h-13ZM10 2v12" /> : <path d="M1 3h2m2 0h10M1 8h2m2 0h10M1 13h2m2 0h10" />}
              </svg>{name}
            </button>)}
          </div>
          <label className="im-search"><Icon name="search" /><input aria-label="Search videos" placeholder="Search videos"
            type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <div className="im-filter">
            <PreferenceSelect compact label="Filter videos" valueLabel={filter === "all" ? "Filter" : undefined}
              value={filter} onChange={setFilter} options={Object.entries(filters)
                .filter(([key]) => review?.approved || key !== "ready")
                .map(([value, label]) => ({ value: value as keyof typeof filters, label }))} />
          </div>
          <button type="button" className="btn-icon" disabled={!!busy || !albums.length} title="Refresh album and clear its selection"
            aria-label="Refresh album" onClick={() => load(album, true)}><Icon name="refresh" /></button>
          <button type="button" className="btn-icon" aria-label="Close" title="Close (Esc)" data-close onClick={close}><Icon name="x" size={16} /></button>
        </header>
        {outcome && <div role="status" className="im-notice">{outcome}</div>}
        {error && <div className="im-notice"><InlineError>{error}</InlineError>
          <button className="btn-quiet" onClick={() => projects.length ? load(album) : start()}>Try again</button></div>}
        {!busy && !error && !projects.length && <div className="im-notice">Create a project on this computer before linking videos.</div>}
        {review && (!review.approved || review.mounts.length > 0) && videos.length > 0 && !busy && <div className="im-notice">
          {review.mounts.length ? <>
            <span>{review.approved ? "Another drive also matches this album. Switching clears this album’s selection."
              : "Allow read-only access to the matching network drive for this session? Only selected originals are read in full."}</span>
            {review.mounts.map(m => <button className="btn-ghost" key={m.id} onClick={() => approve(m.id)}>
              {review.approved ? "Switch to" : "Allow"} {visibleName(m.label)} · {plural(m.count, "video")}
            </button>)}
          </> : "No verified location found. Mount the matching SMB or NFS share on Mac or Linux and refresh. Immich must provide a file checksum. No originals will be downloaded."}
        </div>}
        {busy ? <div className="im-empty" role="status"><Spinner />{busy}</div> :
          subset.length ? <ImmichViews sessionId={sessionId} videos={subset} mode={mode} onMode={switchMode}
            selected={selected} onSelect={select} activeId={active} onActive={setActive} /> :
          !error && <div className="im-empty">
            {query || filter !== "all" ? <>No matching videos.<button className="btn-ghost" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button></>
              : albums.length ? "No videos in this album." : "No albums available. Check album access and reconnect."}
          </div>}
      </div>
    </div>

    <footer className="im-tray">
      <div className="im-strip">
        {selectedVideos.slice(0, 3).map(video => <ImmichThumbnail sessionId={sessionId} key={video.id} id={video.id} className="im-thumb" />)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="im-summary tnum">
          {choices.size ? <><b>{plural(choices.size, "video")}</b><span> · {fmtBytes(total)}{duration(selectedVideos)}</span>
            <button type="button" className="btn-icon" title="Clear selection" aria-label="Clear selection" disabled={!!busy} onClick={() => setChoices(new Map())}><Icon name="x" size={12} /></button></>
            : "No videos selected"}
        </div>
        <div className="im-note"><Icon name="link" /> Originals stay on the network drive</div>
      </div>
      {destination}
      <button className="btn-primary" disabled={!choices.size || !project || !!busy} onClick={() => setConfirm(true)}>
        {choices.size ? "Review " + plural(choices.size, "video") : "Review selection"} <Icon name="arrow" />
      </button>
    </footer>
  </DialogSurface>;
}
