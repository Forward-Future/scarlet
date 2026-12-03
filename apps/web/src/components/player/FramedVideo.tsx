import { useState, type ComponentPropsWithRef, type CSSProperties } from "react";
import { usePlayerStore } from "../../stores/player";

/**
 * Keep the whole playback surface clickable while fitting the hover target to the picture.
 * A parked video decodes out of sight, so it is silent whatever the editor's mute says.
 */
export function FramedVideo({ onClick, frameAspect, parked = false, ...props }: Omit<ComponentPropsWithRef<"video">, "onClick" | "muted"> & { onClick(): void; frameAspect?: number; parked?: boolean }) {
  const muted = usePlayerStore(s => s.muted);
  const [decodedAspect, setDecodedAspect] = useState<number>();
  const readSize = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    const { videoWidth, videoHeight } = event.currentTarget;
    setDecodedAspect(videoWidth && videoHeight ? videoWidth / videoHeight : undefined);
  };
  const aspect = frameAspect ?? decodedAspect;
  const crop = frameAspect !== undefined && decodedAspect !== undefined && Math.abs(frameAspect - decodedAspect) > 0.05;
  return <div className="video-surface" onClick={onClick}>
    <div className="video-frame" data-picture={!!aspect || !!props.poster || undefined}
      style={aspect ? { "--picture-aspect": aspect } as CSSProperties : undefined}>
      <video {...props} muted={parked || muted} className={`block h-full w-full ${crop ? "object-cover" : "object-contain"}`}
        onResize={readSize} onLoadedMetadataCapture={readSize} onEmptied={() => setDecodedAspect(undefined)} />
    </div>
  </div>;
}
