import { useCallback, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type CSSProperties, type SyntheticEvent } from "react";
import { attachFastFileStream, isFastStreamSwapping, notifyFastStreamParked, notifyFastStreamSourceChange } from "../../lib/fastFileStream";
import { player } from "../../lib/player";
import { useVideoHold } from "./useVideoHold";
import { usePlayerStore } from "../../stores/player";
import { useVideoUnderlay } from "./useMonitorPicture";

function guardSwap<E extends SyntheticEvent<HTMLVideoElement>>(handler?: (event: E) => void) {
  return handler && ((event: E) => {
    if (!isFastStreamSwapping(event.currentTarget)) handler(event);
  });
}

/**
 * Keep the whole playback surface clickable while fitting the hover target to the picture.
 * A parked video decodes out of sight, so it is silent whatever the editor's mute says.
 */
export function FramedVideo({
  onClick, frameAspect, parked = false, preview = false, ref, src,
  onPlay, onPause, onEnded, onLoadedMetadata, onTimeUpdate, onError, onWaiting, onCanPlay, onPlaying, onSeeked, onSeeking, onEmptied,
  ...props
}: Omit<ComponentPropsWithRef<"video">, "onClick" | "muted"> & { onClick(): void; frameAspect?: number; parked?: boolean; preview?: boolean }) {
  const muted = usePlayerStore(s => s.muted);
  const [decodedAspect, setDecodedAspect] = useState<number>();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const underlay = useVideoUnderlay(videoRef, parked);
  const srcRef = useRef(src);
  srcRef.current = src;
  const parkedRef = useRef(parked);
  parkedRef.current = parked;
  const hasSrcProp = useRef(src !== undefined);
  if (src !== undefined) hasSrcProp.current = true;

  const setVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (typeof ref === "function") return ref(el);
    if (ref) ref.current = el;
  }, [ref]);

  useLayoutEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    return attachFastFileStream(el, srcRef.current, parkedRef.current, preview);
  }, []);

  useLayoutEffect(() => {
    const el = videoRef.current;
    if (!el || !hasSrcProp.current) return;
    notifyFastStreamSourceChange(el, src);
  }, [src]);

  useLayoutEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    notifyFastStreamParked(el, parked);
  }, [parked]);

  const hold = useVideoHold(speed => {
    const { rate, shuttleRate } = usePlayerStore.getState();
    if (shuttleRate) return;
    const playing = player.isPlaying();
    const fast = Math.max(rate, speed);
    if (fast !== rate) player.setRate(fast);
    // Before has its own play button and borrows the main player's clock and speed.
    if (!playing) onClick();
    return () => {
      const current = usePlayerStore.getState();
      if (current.shuttleRate || current.rate !== fast) return;
      if (!playing) player.pause();
      if (fast !== rate) player.setRate(rate);
    };
  }, src, parked);

  const readSize = (event: SyntheticEvent<HTMLVideoElement>) => {
    const { videoWidth, videoHeight } = event.currentTarget;
    if (videoWidth && videoHeight) setDecodedAspect(videoWidth / videoHeight);
    else if (!isFastStreamSwapping(event.currentTarget)) setDecodedAspect(undefined);
  };
  const aspect = frameAspect ?? decodedAspect;
  const crop = frameAspect !== undefined && decodedAspect !== undefined && Math.abs(frameAspect - decodedAspect) > 0.05;
  return <div className="video-surface" {...hold} onClick={onClick}>
    <div className="video-frame" data-picture={!!aspect || !!props.poster || undefined}
      style={aspect ? { "--picture-aspect": aspect } as CSSProperties : undefined}>
      <canvas ref={underlay} hidden width={0} height={0} aria-hidden className={`absolute inset-0 h-full w-full pointer-events-none ${crop ? "object-cover" : "object-contain"}`} />
      <video {...props} ref={setVideoRef} src={src} muted={parked || muted} className={`relative block h-full w-full ${crop ? "object-cover" : "object-contain"}`}
        onPlay={guardSwap(onPlay)}
        onPause={guardSwap(onPause)}
        onEnded={guardSwap(onEnded)}
        onLoadedMetadata={guardSwap(onLoadedMetadata)}
        onTimeUpdate={guardSwap(onTimeUpdate)}
        onError={guardSwap(onError)}
        onWaiting={guardSwap(onWaiting)}
        onCanPlay={guardSwap(onCanPlay)}
        onPlaying={guardSwap(onPlaying)}
        onSeeked={guardSwap(onSeeked)}
        onSeeking={guardSwap(onSeeking)}
        onResize={readSize}
        onLoadedMetadataCapture={readSize}
        onEmptied={event => {
          if (isFastStreamSwapping(event.currentTarget)) return;
          setDecodedAspect(undefined);
          onEmptied?.(event);
        }} />
    </div>
  </div>;
}
