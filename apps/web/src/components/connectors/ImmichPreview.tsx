import { useEffect, useRef, useState } from "react";
import { localPreview } from "../../lib/client";
import { Icon } from "../ui/primitives";

type PreviewKind = "thumbnail" | "preview" | "video";
type Preview = { key: string; url?: string; failed: boolean };

/** No album credentials, server address or asset identifier ever enter a media element's URL. */
export function useImmichPreview(sessionId: string, id: string | undefined, kind: PreviewKind) {
  const [preview, setPreview] = useState<Preview>();
  const key = id && sessionId + "/" + kind + "/" + id;
  useEffect(() => {
    if (!key || !id) { setPreview(undefined); return; }
    const controller = new AbortController();
    let url: string | undefined;
    void localPreview("/immich/preview", { sessionId, assetId: id, kind }, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(new Blob([data], kind === "video" ? { type: "video/mp4" } : undefined));
      setPreview({ key, url, failed: false });
    }).catch(() => {
      if (!controller.signal.aborted) setPreview({ key, failed: true });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sessionId, id, key, kind]);
  return preview && preview.key === key ? preview : { url: undefined, failed: false };
}

export function ImmichThumbnail({ sessionId, id, large, className }: {
  sessionId: string; id: string; large?: boolean; className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setNear(!!entry?.isIntersecting), { rootMargin: "200px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const [broken, setBroken] = useState<string>();
  const { url, failed } = useImmichPreview(sessionId, near ? id : undefined, large ? "preview" : "thumbnail");
  return <span ref={ref} className={className} style={{ display: "grid", placeItems: "center", overflow: "hidden" }}
    title={failed ? "Preview unavailable. Check the asset.view permission in Immich." : undefined}>
    {url && broken !== url ? <img onError={() => setBroken(url)} alt="" src={url} draggable={false} style={{ width: "100%", height: "100%", minHeight: 0, objectFit: large ? "contain" : "cover" }} />
      : <Icon name="film" size={16} />}
  </span>;
}
