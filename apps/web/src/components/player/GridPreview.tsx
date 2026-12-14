import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { clock, timelineDuration } from "@scarlet/timeline";
import { blurOnPointerClick, releaseTextField } from "../../lib/hotkeys";
import { clientForDevice, IS_MOCK } from "../../lib/client";
import { PageCovered } from "../../lib/pageVisibility";
import { usePlayerStore } from "../../stores/player";
import { previewRevision, tabKey } from "../../stores/projectTabs";
import { selectHeadRender } from "../../stores/project";
import { openGridPlayback, type Cut, type GridPlayback, type Workspace } from "./GridPreviewPlayback";
import { useVideoHold } from "./useVideoHold";
import { useStillTurn } from "../review/QueuedImg";
import { useCutFrame } from "../review/previewFrame";
import { cutFrameUrl, interactiveFrameUrl } from "../review/thumbs";
import { Spinner } from "../ui/primitives";
import "./GridPreview.css";

type PreviewProps = {
  projectId: string;
  device?: string;
  revision?: string;
  /** A blank or offline project has no picture (null). Restored tabs may still be waiting for the catalog. */
  previewAspect?: number | null;
  name: string;
  initialTime: number;
  cache?: Map<string, Workspace>;
  speed?: number;
  onTime(time: number): void;
  onSelect(): void;
  /** Switching computers reloads the window, so wait for a possible double-click first. */
  onSwitchDevice?(startPlayback: boolean): void;
  onExpand(): void;
  playing: boolean;
  onPlaying(playing: boolean): void;
};

/** Each tile owns its media clock. It never attaches to the editor's transport or switches its device. */
export function GridPreview(props: PreviewProps) {
  const { projectId, device, revision, name, cache } = props;
  const client = clientForDevice(device);
  const key = tabKey(projectId, device);
  // Restore the same cut immediately after expanding a monitor. Recheck it in the background as usual.
  const [read, setRead] = useState<{ revision?: string; data?: Workspace } | undefined>(() => {
    const data = cache?.get(key);
    return revision && data && previewRevision(data.project) === revision ? { data } : undefined;
  });
  const [time, setTime] = useState(Math.max(0, props.initialTime));
  const data = read?.data;
  const timeline = data?.timeline;
  const duration = useMemo(() => timeline ? timelineDuration(timeline) : 0, [timeline]);
  const playable = !!timeline && duration > 0;
  const playing = playable && props.playing;
  const picture = useGridPicture(props, playable);

  // Keep the current cut steady while it plays. Pick up edits made in the background when it stops.
  useEffect(() => {
    if (playing || (read && read.revision === revision)) return;
    let current = true;
    void client.workspace(projectId).then(
      data => {
        if (!current) return;
        cache?.set(key, data);
        setRead({ revision, data });
      },
      () => {
        if (!current) return;
        cache?.delete(key);
        setRead({ revision });
      },
    );
    return () => { current = false; };
  }, [client, projectId, revision, playing, read, cache, key]);

  useEffect(() => {
    if (!read || data) return;
    const retry = () => setRead(undefined);
    window.addEventListener("scarlet:reconnected", retry);
    return () => window.removeEventListener("scarlet:reconnected", retry);
  }, [read, data]);

  useEffect(() => {
    if (read && !playable && props.playing) props.onPlaying(false);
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
    // Fit the loading picture and reserve the scrubber before the cut arrives.
    const aspect = read ? null : props.previewAspect;
    return <div className="grid-preview" data-unsized={aspect === undefined ? "" : undefined}>
      <button type="button" className="grid-preview-picture" title={select} aria-label={select}
        style={aspect ? { "--picture-aspect": aspect } as CSSProperties : undefined}
        {...picture}>
        {!read ? <Spinner /> : data ? empty : "Preview unavailable"}
      </button>
      {aspect && <div className="grid-preview-controls" aria-hidden="true" />}
      {read && !data && <button type="button" className="grid-preview-retry" title={`Retry ${name}`}
        onClick={() => setRead(undefined)}>Try again</button>}
    </div>;
  }

  const { width, height, fps } = data.project.settings;
  return <GridCut key={`${timeline.version}:${width}x${height}@${fps}`} {...data} client={client} timeline={timeline}
    name={name} speed={props.speed} picture={picture} duration={duration} time={Math.min(time, duration)}
    onTime={move} playing={playing} onPlaying={props.onPlaying} />;
}

// Select immediately so the sidebar and Space follow the click. Wait for a possible
// double-click before starting audio or switching computers. Pause and keys stay immediate.
function useGridPicture(props: PreviewProps, playable: boolean) {
  const covered = useContext(PageCovered);
  const pending = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), [covered, props.playing]);

  function onClick(event: MouseEvent<HTMLButtonElement>) {
    blurOnPointerClick(event);
    pending.current?.abort();
    if (event.detail > 1) return;
    const { onSwitchDevice, onPlaying, playing } = props;
    if (!onSwitchDevice) props.onSelect();
    if (!playable && !onSwitchDevice) return;
    const activate = () => onSwitchDevice ? onSwitchDevice(playable && !playing) : onPlaying(!playing);
    if (!event.detail || playing) return activate();

    const controller = new AbortController();
    pending.current = controller;
    const cancel = () => controller.abort();
    window.addEventListener("pointerdown", cancel, { capture: true, signal: controller.signal });
    const timer = window.setTimeout(() => {
      cancel();
      activate();
    }, 230);
    controller.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  }
  return { onClick, onDoubleClick() { pending.current?.abort(); props.onExpand(); } };
}

function GridCut(props: Cut & Pick<PreviewProps, "name" | "speed" | "onTime" | "playing" | "onPlaying"> & {
  time: number; picture: ReturnType<typeof useGridPicture>;
}) {
  const { project, timeline, duration, client, playing, time, name, onPlaying, onTime } = props;
  const { width, height, fps } = project.settings;
  const muted = usePlayerStore(s => s.muted);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<GridPlayback>(undefined);
  const savedFile = useRef<string>(undefined);
  const latest = useRef(props);
  latest.current = props;
  const [heldSpeed, setHeldSpeed] = useState<number>();
  const hold = useVideoHold(speed => {
    // A temporary preview stays on this tile, even when selecting its project would reload the window.
    const { playing, onPlaying } = latest.current;
    setHeldSpeed(speed);
    if (!playing) onPlaying(true);
    return () => {
      setHeldSpeed(undefined);
      if (!playing) onPlaying(false);
    };
  });
  const speed = Math.max(props.speed ?? 1, heldSpeed ?? 0);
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

  useLayoutEffect(() => {
    const el = video.current!;
    el.defaultPlaybackRate = el.playbackRate = speed;
  }, [speed]);

  // Allocate a decoder only on Play. Opening four projects should cost just their still frames.
  useLayoutEffect(() => {
    const el = video.current!;
    if (!playing) return;
    let current = true;
    setFailed(false);
    setWaiting(true);
    try {
      const start = latest.current.time >= duration ? 0 : latest.current.time;
      if (start !== latest.current.time) latest.current.onTime(start);
      if (!stream.current) {
        stream.current = openGridPlayback(el, latest.current, start, savedFile.current, failedPlayback);
      } else if (el.ended || start === 0) {
        stream.current.seek(start);
        stream.current.finishSeek();
      }
      el.playbackRate = el.defaultPlaybackRate;
      void el.play().catch(() => { if (current) failedPlayback(); });
    } catch { failedPlayback(); }
    // React runs layout cleanups before the next tile starts, in either grid order.
    return () => {
      current = false;
      if (!el.paused && !el.ended && stream.current) latest.current.onTime(Math.min(duration, stream.current.sourceTime()));
      el.pause();
    };
  }, [playing, duration]);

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

  const transport = `${playing ? "Pause" : "Play"} ${name}`;
  const lastFrame = Math.max(0, Math.ceil(duration * fps - 1e-6) - 1) / fps;
  const src = decoded ? undefined :
    interactiveFrameUrl(cutFrameUrl(project, timeline, Math.min(lastFrame, time), true, false, client), 640);
  const [failedPoster, setFailedPoster] = useState<string>();
  const [shown, release] = useStillTurn(src === failedPoster ? undefined : src);
  const poster = useCutFrame(shown);
  useEffect(() => {
    if (poster === "data:," && shown) setFailedPoster(shown);
  }, [poster, shown]);
  useEffect(() => {
    if (!failedPoster) return;
    const retry = () => setFailedPoster(undefined);
    window.addEventListener("scarlet:reconnected", retry);
    return () => window.removeEventListener("scarlet:reconnected", retry);
  }, [failedPoster]);
  return <div className="grid-preview" onPointerDown={event => releaseTextField(event.target)}>
    <button type="button" className="grid-preview-picture" {...hold} title={transport} aria-label={transport}
      style={{ "--picture-aspect": width / height } as CSSProperties}
      {...props.picture}>
      <span className="grid-preview-frame">
        <video ref={video} muted={muted} playsInline preload="none" aria-hidden="true" onTimeUpdate={followClock}
          onWaiting={() => setWaiting(true)} onPlaying={ready} onLoadedData={ready} onSeeked={ready}
          onPause={event => { if (playing && stream.current && event.currentTarget.paused) onPlaying(false); }}
          onEnded={() => { onTime(duration); onPlaying(false); }} />
        {poster && poster !== "data:," && <img alt="" src={poster} draggable={false}
          onLoad={release} onError={() => { release(); setFailedPoster(shown); }} />}
      </span>
      {failed || (src && src === failedPoster) ? <span className="grid-preview-notice">
        {failed ? "Couldn’t play this video. Click to retry." : "Preview unavailable"}
      </span> : (playing && waiting) || (!decoded && !poster) ? <Spinner className="absolute" /> : null}
    </button>
    <div className="grid-preview-controls">
      <span>{clock(time)}</span>
      <div className="grid-preview-track">
        <span className="grid-preview-cursor" style={{ left: `${100 * time / duration}%` }} />
        <input type="range" aria-label={`Seek in ${name}`} aria-valuetext={clock(time)} min={0} max={duration} step="any" value={time}
          onInput={event => seek(event.currentTarget.valueAsNumber)} onPointerUp={event => { stream.current?.finishSeek(); event.currentTarget.blur(); }}
          onKeyUp={() => stream.current?.finishSeek()} />
      </div>
      <span>{clock(duration)}</span>
    </div>
  </div>;
}
