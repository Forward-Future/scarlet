import { useState } from "react";
import type { KitChoice, ProjectSummary } from "@scarlet/shared";
import { interactiveFrameUrl } from "../../components/review/thumbs";
import { Icon } from "../../components/ui/primitives";
import { builtinStyleGuideByName } from "../../lib/builtinStyleGuides";
import { computerApi } from "../../lib/computerApi";
import { useLutsStore } from "../../stores/luts";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { StyleSpecimen } from "../style-guide/StyleSpecimen";

/** What a look is like: a style's own preview, a transition part-way through, a LUT on a frame of the editor's footage. */
export function KitPicture({ item, footage }: { item: KitChoice; footage?: ProjectSummary["poster"] }) {
  const guide = useStyleGuidesStore(s => s.styleGuides.find(g => g.id === item.id));
  const lut = useLutsStore(s => s.luts.find(l => l.id === item.id));
  const [broken, setBroken] = useState("");

  if (item.kind === "transition") return <video src={computerApi().transitionPackMediaUrl(item.id)} muted playsInline preload="metadata" aria-hidden="true"
    onLoadedMetadata={e => { e.currentTarget.currentTime = e.currentTarget.duration * 0.45 || 0; }} />;
  const src = guide?.preview ? computerApi().styleGuidePreviewUrl(guide.id, guide.preview.updatedAt)
    : lut && footage ? interactiveFrameUrl(computerApi().frameUrl(footage.mediaId, footage.time, 320, lut.path)) : undefined;
  if (src && src !== broken) return <img src={src} alt="" loading="lazy" onError={() => setBroken(src)} />;
  const preset = guide && builtinStyleGuideByName(guide.name);
  return preset ? <StyleSpecimen preset={preset} /> : <Icon name="image" size={18} />;
}
