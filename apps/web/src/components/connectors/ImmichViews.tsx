import type { ImmichItem } from "@scarlet/shared";
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { visibleName } from "../../lib/fileName";
import { clock, fmtBytes, plural } from "../../lib/format";
import { Icon, Spinner } from "../ui/primitives";
import { ImmichThumbnail, useImmichPreview } from "./ImmichPreview";
import "./ImmichViews.css";

export type ImmichMode = "grid" | "viewer" | "table";
type ListMode = Exclude<ImmichMode, "viewer">;
type Props = {
  sessionId: string;
  videos: ImmichItem[];
  mode: ImmichMode;
  onMode(mode: ImmichMode): void;
  selected: ReadonlySet<string>;
  onSelect(ids: string[], select: boolean): void;
  activeId: string | undefined;
  onActive(id: string): void;
};

const columns = { name: "Filename", capturedAt: "Captured", durationMs: "Duration", format: "Format", size: "Size", status: "Status" };
type Column = keyof typeof columns;
type Sort = { column: Column; ascending: boolean };
const newest: Sort = { column: "capturedAt", ascending: false };
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });
const fullDay = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" });
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

function captured(video: ImmichItem, view: ImmichMode) {
  const d = new Date(video.capturedAt);
  if (!Number.isFinite(d.getTime())) return "Unknown date";
  if (view === "grid") return (d.getFullYear() === new Date().getFullYear() ? day : fullDay).format(d);
  return (view === "table" ? shortDay : fullDay).format(d) + " · " + time.format(d);
}

function format(video: ImmichItem) {
  const { width, height, fps } = video;
  const lines = width && height && Math.min(width, height);
  const resolution = lines === 2160 ? "4K" : lines === 4320 ? "8K" : lines ? lines + "p" : "";
  return [resolution, fps && Number(fps.toFixed(2)) + " fps"].filter(Boolean).join(" · ");
}

const size = (v: ImmichItem) => v.size == null ? "" : fmtBytes(v.size);
const status = (v: ImmichItem) => v.status === "ready" ? "Ready" : v.status === "existing" ? "In project" : "Unavailable";
const picked = (v: ImmichItem, props: Props) => v.status === "ready" && props.selected.has(v.id);

function sortValue(v: ImmichItem, column: Column) {
  switch (column) {
    case "capturedAt": return Date.parse(v.capturedAt);
    case "format": return v.width && v.height ? v.width * v.height : undefined;
    case "status": return status(v);
    case "durationMs": return v.durationMs ?? (v.duration ? v.duration.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000 : undefined);
    default: return v[column];
  }
}

function sorted(videos: ImmichItem[], { column, ascending }: Sort) {
  const missing = (value: unknown) => value == null || Number.isNaN(value);
  const rows = videos.map(video => ({ video, value: sortValue(video, column) }));
  rows.sort(({ video: a, value: x }, { video: b, value: y }) => {
    if (missing(x) || missing(y)) return Number(missing(x)) - Number(missing(y));
    const diff = typeof x === "number" && typeof y === "number" ? x - y : names.compare(String(x), String(y));
    return (diff || (column === "format" ? (a.fps ?? 0) - (b.fps ?? 0) : 0)) * (ascending ? 1 : -1);
  });
  return rows.map(({ video }) => {
    const name = visibleName(video.name);
    return name === video.name ? video : { ...video, name };
  });
}

function State({ video, iconOnly }: { video: ImmichItem; iconOnly?: boolean }) {
  const { status: state, reason } = video;
  const title = reason || status(video);
  return <span className={"iv-state is-" + state} title={title} role={iconOnly ? "img" : undefined} aria-label={iconOnly ? title : undefined}>
    <Icon name={state === "ready" ? "check" : state === "existing" ? "link" : "warning"} />
    {!iconOnly && <span className="truncate">{status(video)}</span>}
  </span>;
}

function Tick({ video, view }: { video: ImmichItem; view: Props }) {
  if (video.status !== "ready") return <State video={video} iconOnly={view.mode !== "grid"} />;
  return <label className="iv-tick">
    <input type="checkbox" aria-label={"Select " + video.name} checked={picked(video, view)}
      onChange={event => view.onSelect([video.id], event.target.checked)} />
  </label>;
}

function Batch({ videos, view }: { videos: ImmichItem[]; view: Props }) {
  const ids = videos.filter(v => v.status === "ready").map(v => v.id);
  const count = ids.filter(id => view.selected.has(id)).length;
  const all = !!count && count === ids.length;
  if (view.mode === "table") return <label className="iv-tick">
    <input type="checkbox" aria-label="Select all available videos" disabled={!ids.length} checked={all}
      ref={input => { if (input) input.indeterminate = count > 0 && !all; }}
      onChange={() => view.onSelect(ids, !all)} />
  </label>;
  return ids.length ? <button type="button" className="btn-quiet ml-auto px-1 text-detail"
    onClick={() => view.onSelect(ids, !all)}>{all ? "Deselect day" : "Select day"}</button> : null;
}

function openVideo(view: Props, id: string) {
  view.onActive(id);
  view.onMode("viewer");
}

function Gallery({ view }: { view: Props }) {
  const days = useMemo(() => {
    const groups = new Map<string, ImmichItem[]>();
    for (const video of view.videos) {
      const key = captured(video, "grid");
      const group = groups.get(key);
      if (group) group.push(video);
      else groups.set(key, [video]);
    }
    return groups;
  }, [view.videos]);
  return <div className="iv-gallery">
    {[...days].map(([label, group]) => <section key={label}>
      <div className="flex items-center min-h-13 gap-2.5">
        <h3 className="text-sm font-semibold tracking-tight">{label}</h3>
        <span className="text-detail text-dim">{plural(group.length, "video")}</span>
        <Batch videos={group} view={view} />
      </div>
      <div className="iv-grid">
        {group.map(video => <article key={video.id} className="min-w-0">
          <div className="iv-frame" data-selected={picked(video, view)} data-status={video.status}>
            <ImmichThumbnail sessionId={view.sessionId} id={video.id} className="iv-picture" />
            <Tick video={video} view={view} />
            {video.favorite && <svg className="iv-favorite" width="15" height="15" viewBox="0 0 16 16" role="img" aria-label="Favorite">
              <path fill="currentColor" d="M8 14.5C6 13 1 9 1 5.7A3.8 3.8 0 0 1 8 3.5a3.8 3.8 0 0 1 7 2.2C15 9 10 13 8 14.5Z" />
            </svg>}
            {video.duration && <span className="iv-duration">{video.duration}</span>}
            <button type="button" className="iv-open" data-still={!video.playable} aria-label={"Preview " + video.name} title="Preview"
              onClick={() => openVideo(view, video.id)}>
              <Icon name={video.playable ? "play" : "fullscreen"} />
            </button>
          </div>
          <button type="button" className="iv-name block mt-2 text-sm font-semibold truncate max-w-full" title={video.name}
            onClick={() => openVideo(view, video.id)}>{video.name}</button>
          <div className="flex justify-between gap-1 mt-0.5 text-detail text-dim">
            <span className="text-muted whitespace-nowrap">{size(video)}</span><span className="truncate">{format(video)}</span>
          </div>
        </article>)}
      </div>
    </section>)}
  </div>;
}

function Details({ view, sort, onSort }: { view: Props; sort: Sort; onSort(sort: Sort): void }) {
  return <table className="iv-table" aria-label="Video details">
    <thead><tr>
      <th><Batch videos={view.videos} view={view} /></th>
      {(Object.keys(columns) as Column[]).map(column => {
        const current = sort.column === column;
        const ascending = current ? !sort.ascending : !["capturedAt", "size", "durationMs"].includes(column);
        return <th key={column} scope="col" aria-sort={current ? (sort.ascending ? "ascending" : "descending") : "none"}>
          <button type="button" onClick={() => onSort({ column, ascending })}>
            {columns[column]}{current && <span className={sort.ascending ? "-rotate-90" : "rotate-90"}><Icon name="arrow" size={12} /></span>}
          </button>
        </th>;
      })}
    </tr></thead>
    <tbody>{view.videos.map(video => <tr key={video.id} data-selected={picked(video, view)}>
      <td><Tick video={video} view={view} /></td>
      <td><button type="button" className="iv-name" onClick={() => openVideo(view, video.id)} title={video.name}>
        <ImmichThumbnail sessionId={view.sessionId} id={video.id} className="iv-thumb" />
        <span className="min-w-0">
          <strong className="block truncate font-medium">{video.name}</strong>
          <span className="iv-compact truncate">{video.status === "ready" ? format(video) : status(video)}</span>
        </span>
      </button></td>
      <td title={captured(video, "viewer")}>{captured(video, "table")}</td>
      <td>{video.duration || "—"}</td>
      <td>{format(video) || "—"}</td>
      <td>{size(video) || "—"}</td>
      <td><State video={video} /></td>
    </tr>)}</tbody>
  </table>;
}

/** A poster costs one image. Only the play button requests a video and no controls can unmute it. */
function Preview({ sessionId, video }: { sessionId: string; video: ImmichItem }) {
  const [requested, setRequested] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const screen = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const { url, failed } = useImmichPreview(sessionId, video.playable && requested && !blocked ? video.id : undefined, "video");
  const unavailable = !video.playable || failed || blocked;
  const src = requested && !unavailable ? url : undefined;
  const loading = requested && !src && !unavailable;
  const play = (el: HTMLVideoElement) => {
    el.muted = true;
    void el.play().catch(error => {
      if (player.current === el && error?.name !== "AbortError") setBlocked(true);
    });
  };
  const toggle = () => {
    if (!requested) return setRequested(true);
    const el = player.current;
    if (!el) return;
    if (!el.paused) el.pause();
    else play(el);
  };
  useLayoutEffect(() => {
    const el = player.current;
    if (!el) return;
    play(el);
    return () => { el.pause(); };
  }, [src]);

  return <div className="iv-screen" ref={screen}>
    <ImmichThumbnail sessionId={sessionId} id={video.id} large className="iv-picture" />
    {src && <video ref={player} src={src} muted playsInline disablePictureInPicture aria-label={"Preview of " + video.name}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onError={() => setBlocked(true)}
      onTimeUpdate={e => setPosition(e.currentTarget.currentTime)}
      onLoadedMetadata={e => { if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration); }} />}
    {unavailable ? <span className="iv-note">Video preview unavailable</span> : <>
      <button type="button" className="iv-play" aria-label={playing ? "Pause preview" : "Play preview"}
        disabled={loading} onClick={toggle}>
        {!playing && <span>{loading ? <Spinner /> : <Icon name="play" size={22} />}</span>}
      </button>
      <div className="iv-controls">
        <button type="button" className="btn-icon" aria-label={playing ? "Pause" : "Play"} disabled={loading}
          onClick={toggle}><Icon name={playing ? "pause" : "play"} size={16} /></button>
        <span>{clock(position)}</span>
        <input type="range" min={0} max={duration || 1} step={0.01} aria-label="Preview position" value={position}
          style={{ "--iv-played": duration ? (position / duration) * 100 + "%" : "0%" } as CSSProperties}
          disabled={!duration} onChange={e => {
            if (player.current) player.current.currentTime = e.currentTarget.valueAsNumber;
            setPosition(e.currentTarget.valueAsNumber);
          }} />
        <span>{duration ? clock(Math.round(duration)) : "—"}</span>
        {document.fullscreenEnabled && <button type="button" className="btn-icon" aria-label="Toggle full screen"
          onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : screen.current?.requestFullscreen())
            ?.catch(() => {})}><Icon name="fullscreen" size={16} /></button>}
      </div>
    </>}
  </div>;
}

function Viewer({ view, from }: { view: Props; from: ListMode }) {
  const { videos, activeId, sessionId, onActive } = view;
  const index = Math.max(0, videos.findIndex(video => video.id === activeId));
  const current = videos[index]!;
  const selected = picked(current, view);
  const navigate = (step: number) => onActive(videos[(index + step + videos.length) % videos.length]!.id);
  const viewer = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { viewer.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    active.current?.scrollIntoView?.({ block: "nearest" });
  }, [current.id, index]);

  return <div className="iv-viewer" ref={viewer} tabIndex={-1} onKeyDown={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented ||
        (event.target instanceof HTMLInputElement && event.target.type === "range")) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    navigate(event.key === "ArrowLeft" ? -1 : 1);
  }}>
    <div className="iv-monitor">
      <div className="iv-toolbar">
        <button type="button" className="btn-quiet -ml-2 px-2" onClick={() => view.onMode(from)}>
          <span className="rotate-180"><Icon name="arrow" /></span> Back to {from === "grid" ? "gallery" : "table"}
        </button>
        <span className="iv-kind">{current.playable ? "Preview" : "Still frame"}</span>
        <button type="button" className="btn-icon ml-auto" aria-label="Previous video" disabled={videos.length < 2}
          onClick={() => navigate(-1)}><span className="rotate-180"><Icon name="chevron" /></span></button>
        <span>{index + 1} of {videos.length}</span>
        <button type="button" className="btn-icon" aria-label="Next video" disabled={videos.length < 2}
          onClick={() => navigate(1)}><Icon name="chevron" /></button>
      </div>
      <Preview key={sessionId + "/" + current.id} sessionId={sessionId} video={current} />
      <div className="iv-info">
        <div className="min-w-0">
          <h3 className="truncate text-base font-medium text-fg" title={current.name}>{current.name}</h3>
          <div>{[size(current), current.duration, format(current)].filter(Boolean).join(" · ")}</div>
          <div>{captured(current, "viewer")}</div>
          {current.reason && <div className="text-warn">{current.reason}</div>}
        </div>
        {current.status !== "ready" ? <State video={current} /> :
          <button type="button" className={selected ? "btn-ghost" : "btn-primary"} aria-pressed={selected}
            onClick={() => view.onSelect([current.id], !selected)}>
            <Icon name={selected ? "check" : "plus"} /> {selected ? "Selected" : "Select"}
          </button>}
      </div>
    </div>
    <div className="iv-queue" role="list" aria-label="Clip list">
      {videos.map(video => <div role="listitem" key={video.id} ref={video === current ? active : undefined}
        className="iv-item" data-active={video === current}>
        <button type="button" aria-current={video === current} onClick={() => onActive(video.id)} title={video.name}>
          <span className="iv-mini">
            <ImmichThumbnail sessionId={sessionId} id={video.id} className="iv-picture" />
            {video.playable && <span><Icon name="play" size={9} /></span>}
          </span>
          <span className="min-w-0">
            <strong className="block truncate font-medium">{video.name}</strong>
            <span className="block mt-1 text-detail text-muted truncate">{[video.duration, size(video)].filter(Boolean).join(" · ")}</span>
          </span>
        </button>
        <Tick video={video} view={view} />
      </div>)}
    </div>
  </div>;
}

export function ImmichViews(props: Props) {
  const { videos, mode } = props;
  const [sort, setSort] = useState(newest);
  const [from, setFrom] = useState<ListMode>("grid");
  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const order = (mode === "viewer" ? from : mode) === "table" ? sort : newest;
  const ordered = useMemo(() => sorted(videos, order), [videos, order]);
  const view = { ...props, videos: ordered };
  useLayoutEffect(() => {
    if (mode === "viewer") return;
    if (mode !== from) {
      setFrom(mode);
      scroll.current = 0;
    }
    if (list.current) list.current.scrollTop = scroll.current;
  }, [mode, from]);
  return <div className="immich-views tnum" data-log-private>
    {!videos.length ? <div className="m-auto text-description text-muted">No videos to show.</div> :
      mode === "viewer" ? <Viewer view={view} from={from} /> :
      <div className="iv-list" ref={list} onScroll={event => { scroll.current = event.currentTarget.scrollTop; }}>
        {mode === "grid" ? <Gallery view={view} /> : <Details view={view} sort={sort} onSort={setSort} />}
      </div>}
  </div>;
}
