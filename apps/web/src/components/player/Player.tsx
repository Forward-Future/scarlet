import { interactiveFrameUrl } from "../review/thumbs";
import { fullRenderContext } from "@scarlet/shared";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isPlayableMedia, type MediaAsset } from "@scarlet/timeline";
import { canPlayOriginal, playsChosenTrack } from "../../lib/upload";
import { api, IS_MOCK } from "../../lib/client";
import { CutStream } from "./CutStream";
import { FramedVideo } from "./FramedVideo";
import { SourcePlayer } from "./SourcePlayer";
import { logPlayRefusal } from "../../lib/playbackLog";
import { player } from "../../lib/player";
import { failureReason } from "../../lib/threads";
import { usePlayerStore } from "../../stores/player";
import type { ProjectTabState } from "../../stores/projectTabCache";
import { selectHeadRender, useProjectStore } from "../../stores/project";
import { useShownCut } from "../../stores/shownCut";
import { Icon, Spinner } from "../ui/primitives";

export const Player = memo(function Player({ source, autoPlaySource, cut, hidden, active, rejectedOriginal, onRejectOriginal, onMedia, tab, openingTime }: {
  tab?: ProjectTabState;
  openingTime?: number;
  source?: MediaAsset;
  autoPlaySource: boolean;
  cut: boolean;
  hidden: boolean;
  active: boolean;
  rejectedOriginal?: string;
  onRejectOriginal(id: string): void;
  onMedia(): void;
}) {
  const current = useProjectStore(useShallow(s => {
    if (!cut || !s.current) return null;
    const { id, project, renders, fullRenderKeys, historyRevision } = s.current;
    return { id, project, renders, fullRenderKeys, historyRevision };
  }));
  const hasMedia = useProjectStore(s => !!s.current?.media.length);
  // The working cut on screen, which holds while the video plays.
  const shownCut = useShownCut();
  const head = current ? shownCut.head : undefined;
  const timeline = current ? shownCut.timeline : undefined;
  const context = head && current && fullRenderContext(current.project);
  useEffect(() => {
    const store = useProjectStore.getState();
    if (active && !hidden && context && store.current?.fullRenderKeys?.context !== context) void store.refreshFullRenders();
  }, [context, active, hidden, current?.historyRevision]);
  // The edit can move on before its new timeline has been read, and stay so while that read is tried again. Meanwhile
  // the timeline on screen is the one before, and it plays as itself: the new version's file, or its footage at the old
  // version's places, would play something the timeline doesn't show.
  const shown = head && timeline ? timeline.version : head;
  const render = head && current && shown === head ? selectHeadRender({ ...current, project: { ...current.project, head } }) : undefined;
  // Keep using the same bytes for playback and range seeks throughout this viewing session.
  const [startedOnOriginal] = useState(() => !!source && !isPlayableMedia(source) && canPlayOriginal(source));
  const original = startedOnOriginal && source?.id !== rejectedOriginal;
  const resume = useRef(false);
  const [streamingOn, setStreamingOn] = useState<string>();
  const [playingCutFile, setPlayingCutFile] = useState<string>();
  const branchPrefix = `${current?.id ?? ""}:${shownCut.branch ?? "main"}:`;
  const streamToken = `${branchPrefix}${head ?? ""}`;
  const streamTokenRef = useRef(streamToken);
  streamTokenRef.current = streamToken;
  const startStreaming = useCallback(() => setStreamingOn(streamTokenRef.current), []);
  // Keep using the active stream across seamless live updates while playing; clear on paused version changes.
  const streaming = !!streamingOn && (streamingOn === streamToken || (usePlayerStore.getState().playing && streamingOn.startsWith(branchPrefix)));
  useEffect(() => {
    if (!usePlayerStore.getState().playing) setStreamingOn(cur => cur === streamToken ? cur : undefined);
  }, [streamToken]);
  // A recording with several audio tracks plays its preview of the chosen one, never the raw original.
  const chosenTrack = !!source && playsChosenTrack(source);
  const src = source
    ? original ? api.mediaFileUrl(source.id) : isPlayableMedia(source) ? api.mediaFileUrl(source.id, true, chosenTrack ? source.audioTrack ?? 0 : undefined) : undefined
    : playingCutFile ?? (!streaming && render?.state === "done" ? api.renderFileUrl(render.id) : IS_MOCK && shown ? api.renderFileUrl(shown) : undefined);
  const [failedSrc, setFailedSrc] = useState<string>();
  const attach = useCallback((el: HTMLVideoElement | null) => {
    if (el) player.attach(el);
    else player.detach();
  }, []);
  if (source?.kind === "video" && source.duration && (source.color?.hdr || source.previewMode === "on-demand" || (chosenTrack && isPlayableMedia(source)) ||
    (!startedOnOriginal && isPlayableMedia(source) && canPlayOriginal(source) && source.id !== rejectedOriginal))) {
    // Another track picked plays from the start of its own preview, not the old track's bytes.
    return <SourcePlayer key={chosenTrack ? `track-${source.audioTrack ?? 0}` : undefined} id={source.id} name={source.name} duration={source.duration}
      autoPlay={autoPlaySource && active && !hidden} hidden={hidden} previewOnly={!!source.color?.hdr} original={chosenTrack ? api.mediaFileUrl(source.id, true) : undefined} />;
  }
  // The monitor stays transparent round the picture so it floats against the stage.
  if (!src && head && current && timeline) return <div hidden={hidden} className="absolute inset-0">
    <CutStream project={current.project} timeline={timeline} version={timeline.version} onStart={startStreaming} tab={tab} openingTime={openingTime} />
  </div>;
  return (
    <div hidden={hidden} className="absolute inset-0">
      {src && failedSrc !== src ? (
        <FramedVideo key={src} ref={attach} src={src} preview={!source}
          frameAspect={IS_MOCK && !source && current ? current.project.settings.width / current.project.settings.height : undefined}
          poster={source?.kind === "video" ? interactiveFrameUrl(api.frameUrl(source.id, 0, 960)) : undefined}
          playsInline preload={hidden ? "none" : original ? "auto" : "metadata"}
          autoPlay={!!source && autoPlaySource && source.id !== rejectedOriginal && active && !hidden}
          aria-label={source ? source.name : "The video"}
          onPlay={source ? undefined : () => setPlayingCutFile(src)}
          onPause={source ? undefined : () => setPlayingCutFile(undefined)}
          onEnded={source ? undefined : () => setPlayingCutFile(undefined)}
          onError={e => {
            if (original && source?.kind === "video") {
              const v = e.currentTarget;
              const saved = usePlayerStore.getState();
              if (v.currentTime > 0) saved.setTime(v.currentTime);
              resume.current = !v.paused || saved.playing || (!v.readyState && autoPlaySource);
              onRejectOriginal(source.id);
            } else setFailedSrc(src);
          }} onClick={() => player.toggle()}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            const saved = usePlayerStore.getState();
            v.currentTime = Math.min(saved.time, Number.isFinite(v.duration) ? v.duration : saved.time);
            v.playbackRate = saved.shuttleRate > 0 ? saved.shuttleRate : saved.rate;
            if (resume.current && active && !hidden) void v.play().catch(error => logPlayRefusal(v, "monitor-resume", error));
            resume.current = false;
          }} />
      ) : (
        <div className="absolute inset-0 grid place-items-center p-6 text-center">
          {src && failedSrc === src ? <div>
            <p>Couldn’t play this video.</p>
            <button className="btn-ghost mt-2" onClick={() => setFailedSrc(undefined)}>Retry</button>
          </div> : source && !isPlayableMedia(source) ? <div>
            {source.status === "failed" ? <p>{failureReason(source.error) ?? "The preview couldn’t be prepared."}</p>
              : <span className="inline-flex flex-wrap justify-center gap-2 items-center"><Spinner /> <span>Preparing a compatible preview…</span></span>}
          </div> : <div>
            <p className="font-medium">{hasMedia ? "No playable footage yet" : "Blank project"}</p>
            {!hasMedia && <p className="mt-1 text-sm text-muted">Drop footage here, or ask Scarlet to start from scratch.</p>}
            <button className="btn-ghost mt-3" onClick={onMedia}><Icon name="film" /> {hasMedia ? "View media" : "Add footage"}</button>
          </div>}
        </div>
      )}
    </div>
  );
});
