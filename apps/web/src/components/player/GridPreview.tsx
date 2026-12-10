import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { clock, timelineDuration } from "@scarlet/timeline";
import { blurOnPointerClick, releaseTextField } from "../../lib/hotkeys";
import { clientForDevice, IS_MOCK } from "../../lib/client";
import { selectHeadRender } from "../../stores/project";
import { openGridPlayback, type Cut, type GridPlayback, type Workspace } from "./GridPreviewPlayback";
import { audioSpans, barsPath, waveformBars, waveformScale } from "../review/TimelineWaveform";
import { useCutFrame } from "../review/previewFrame";
import { cutFrameUrl, interactiveFrameUrl } from "../review/thumbs";
import { Icon, Spinner } from "../ui/primitives";
import "./GridPreview.css";

type PreviewProps = {
  projectId: string;
  device?: string;
  revision?: string;
  name: string;
  active: boolean;
  initialTime: number;
  speed?: number;
  onTime(time: number): void;
  onSelect(): void;
  playback?: { sequence: number; playing: boolean };
  onPlaying(playing: boolean): void;
};

/** Each tile owns its media clock. It never attaches to the editor's transport or switches its device. */
export function GridPreview(props: PreviewProps) {
  const { projectId, device, revision, playback, name, onSelect } = props;
  const client = clientForDevice(device);
  const [read, setRead] = useState<{ revision?: string; data?: Workspace }>();
  const [playing, setPlaying] = useState(false);
  const lastCommand = useRef<number>(undefined);
  const [time, setTime] = useState(Math.max(0, props.initialTime));
  const data = read?.data;
  const timeline = data?.timeline;
  const duration = useMemo(() => timeline ? timelineDuration(timeline) : 0, [timeline]);
  const playable = !!timeline && duration > 0;

  // Keep the current cut steady while it plays. Pick up edits made in the background when it stops.
  useEffect(() => {
    if (playing || (read && read.revision === revision)) return;
    let current = true;
    void client.workspace(projectId).then(
      data => { if (current) setRead({ revision, data }); },
      () => { if (current) setRead({ revision }); },
    );
    return () => { current = false; };
  }, [client, projectId, revision, playing, read]);

  useEffect(() => {
    if (!read || data) return;
    const retry = () => setRead(undefined);
    window.addEventListener("scarlet:reconnected", retry);
    return () => window.removeEventListener("scarlet:reconnected", retry);
  }, [read, data]);

  function play(value: boolean) {
    setPlaying(value);
    props.onPlaying(value);
  }
  useEffect(() => {
    if (!read || !playback || lastCommand.current === playback.sequence) return;
    lastCommand.current = playback.sequence;
    play(playable && playback.playing);
  });

  function move(value: number) {
    setTime(value);
    props.onTime(value);
  }

  useEffect(() => {
    if (playable && time > duration) move(duration);
  });

  const select = `Select ${name}`;
  if (!data || !timeline || !playable) {
    const empty = !data?.project.media.length ? "Blank project" : "No edit yet";
    return <div className="grid-preview">
      <button type="button" className="grid-preview-picture" title={select} aria-label={select} onClick={event => { blurOnPointerClick(event); onSelect(); }}>
        {!read ? <Spinner /> : data ? empty : "Preview unavailable"}
      </button>
      {read && !data && <button type="button" className="grid-preview-retry" title={`Retry ${name}`}
        onClick={() => setRead(undefined)}>Try again</button>}
    </div>;
  }

  const { width, height, fps } = data.project.settings;
  return <GridCut key={`${timeline.version}:${width}x${height}@${fps}`} {...data} client={client} timeline={timeline}
    name={name} active={props.active} speed={props.speed} onSelect={onSelect} duration={duration} time={Math.min(time, duration)}
    onTime={move} playing={playing} onPlaying={play} />;
}

function GridCut(props: Cut & Pick<PreviewProps, "name" | "active" | "speed" | "onTime" | "onSelect" | "onPlaying"> & { playing: boolean; time: number }) {
  const { project, timeline, duration, client, playing, time, name, onPlaying, onTime } = props;
  const { width, height, fps } = project.settings;
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<GridPlayback>(undefined);
  const savedFile = useRef<string>(undefined);
  const latest = useRef(props);
  latest.current = props;
  const [decoded, setDecoded] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => () => {
    stream.current?.dispose();
    stream.current = undefined;
  }, []);

  // Check existing files without making Play wait for the catalog or starting a full render.
  useEffect(() => {
    if (IS_MOCK || stream.current) return;
    let live = true;
    void client.renders(project.id, { kind: "full", version: timeline.version }).then(result => {
      if (!live || stream.current) return;
      const preview = selectHeadRender({ id: project.id, project, ...result }, "preview");
      savedFile.current = preview?.state === "done" ? client.renderFileUrl(preview.id) : undefined;
    }).catch(() => { /* The cut can still stream. */ });
    return () => { live = false; };
  }, [client, project, timeline.version]);

  function failedPlayback() {
    stream.current?.dispose();
    stream.current = undefined;
    savedFile.current = undefined;
    setDecoded(false);
    setFailed(true);
    latest.current.onPlaying(false);
  }

  // Allocate a decoder only on Play. Opening four projects should cost just their still frames.
  useLayoutEffect(() => {
    const el = video.current!;
    if (!playing) {
      if (!el.paused && !el.ended && stream.current) latest.current.onTime(Math.min(duration, stream.current.sourceTime()));
      el.pause();
      return;
    }
    let current = true;
    setFailed(false);
    setWaiting(true);
    el.muted = true;
    try {
      const start = latest.current.time >= duration ? 0 : latest.current.time;
      if (start !== latest.current.time) latest.current.onTime(start);
      el.defaultPlaybackRate = props.speed ?? 1;
      if (!stream.current) {
        stream.current = openGridPlayback(el, latest.current, start, savedFile.current, failedPlayback);
      } else if (el.ended || start === 0) {
        stream.current.seek(start);
        stream.current.finishSeek();
      }
      el.playbackRate = el.defaultPlaybackRate;
      void el.play().catch(() => { if (current) failedPlayback(); });
    } catch { failedPlayback(); }
    return () => { current = false; };
  }, [playing, duration, props.speed]);

  function seek(at: number) {
    onTime(at);
    setFailed(false);
    stream.current?.seek(at);
  }
  function followClock() {
    if (!stream.current) return;
    const at = Math.min(duration, Math.max(0, stream.current.sourceTime()));
    onTime(at);
    if (playing && at >= duration) onPlaying(false);
  }
  function ready() {
    setDecoded(true);
    setWaiting(false);
  }

  const select = `Select ${name}`;
  const transport = `${playing ? "Pause" : "Play"} ${name}`;
  const lastFrame = Math.max(0, Math.ceil(duration * fps - 1e-6) - 1) / fps;
  const poster = useCutFrame(decoded ? undefined :
    interactiveFrameUrl(cutFrameUrl(project, timeline, Math.min(lastFrame, time), true, false, client), 640));
  return <div className="grid-preview" onPointerDown={event => releaseTextField(event.target)}>
    <button type="button" className="grid-preview-picture" title={select} aria-label={select} aria-pressed={props.active}
      onClick={event => { blurOnPointerClick(event); props.onSelect(); }}>
      <span className="grid-preview-frame" style={{ "--picture-aspect": width / height } as CSSProperties}>
        <video ref={video} muted playsInline preload="none" aria-hidden="true" onTimeUpdate={followClock}
          onWaiting={() => setWaiting(true)} onPlaying={ready} onLoadedData={ready} onSeeked={ready}
          onPause={event => { if (playing && stream.current && event.currentTarget.paused) onPlaying(false); }}
          onEnded={() => { onTime(duration); onPlaying(false); }} />
        {poster && poster !== "data:," && <img alt="" src={poster} draggable={false} />}
      </span>
      {failed || poster === "data:," ? <span className="grid-preview-notice">
        {failed ? "Couldn’t play this edit. Press Play to retry." : "Preview unavailable"}
      </span> : (playing && waiting) || (!decoded && !poster) ? <Spinner className="absolute" /> : null}
    </button>
    <div className="grid-preview-controls">
      <button type="button" aria-label={transport} title={transport} onClick={event => { blurOnPointerClick(event); onPlaying(!playing); }}>
        <Icon name={playing ? "pause" : "play"} size={14} />
      </button>
      <span>{clock(time)}</span>
      <div className="grid-preview-track">
        <MiniWaveform project={project} timeline={timeline} duration={duration} client={client} />
        <span className="grid-preview-cursor" style={{ left: `${100 * time / duration}%` }} />
        <input type="range" aria-label={`Seek in ${name}`} aria-valuetext={clock(time)} min={0} max={duration} step="any" value={time}
          onInput={event => seek(event.currentTarget.valueAsNumber)} onPointerUp={event => { stream.current?.finishSeek(); event.currentTarget.blur(); }}
          onKeyUp={() => stream.current?.finishSeek()} />
      </div>
      <span>{clock(duration)}</span>
    </div>
  </div>;
}

/** Use only peaks already on disk. A missing waveform should never start a background job in another project. */
function MiniWaveform({ project, timeline, duration, client }: Cut) {
  const [path, setPath] = useState("");
  useEffect(() => {
    let current = true;
    const spans = audioSpans({ timeline, media: project.media }, 0, duration);
    const ids = new Set(spans.map(span => span.id));
    if (!ids.size) return;
    // Bound disk reads when several large projects open together. Use the longest recordings first.
    const sources = project.media.filter(m => ids.has(m.id) && m.duration).sort((a, b) => b.duration! - a.duration!).slice(0, 4);
    const reads = sources.map(async m => [m.id, await client.waveform(m.id, 0, m.duration!, 1024, true)] as const);
    void Promise.allSettled(reads).then(results => {
      if (!current) return;
      const waves = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
      const { body } = waveformBars(spans, new Map(waves), 0, duration, 512);
      setPath(barsPath(body, waveformScale(body)));
    }).catch(() => {});
    return () => { current = false; };
  }, [client, duration, project.media, timeline]);
  return path ? <svg viewBox="0 0 512 100" preserveAspectRatio="none" aria-hidden="true">
    <path d={path} stroke="currentColor" />
  </svg> : null;
}
