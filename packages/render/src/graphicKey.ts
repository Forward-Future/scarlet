import type { MediaAsset } from "@scarlet/timeline";

// Per-job only. A locally keyed segment must not replace the SHA needed to verify the stored movie.
// A pass over a job's inputs has also already checked which original files are available.
const input = Symbol("graphic render input");
type GraphicInput = MediaAsset & { [input]?: { file?: string; localKey?: string } };

export function graphicRenderInput(asset: MediaAsset, file?: string, localKey?: string): MediaAsset {
  const copy: GraphicInput = { ...asset, [input]: { file, localKey } };
  return copy;
}

export function checkedGraphicFile(asset: GraphicInput) {
  return asset[input]?.file;
}

export function renderSourceHash(asset?: GraphicInput) {
  return asset?.[input]?.localKey ?? asset?.hash;
}
