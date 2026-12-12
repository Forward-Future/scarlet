/** One picture of a strip: a whole image, or one frame of a sheet of them side by side. */
export interface ShownStill { img: HTMLImageElement | HTMLCanvasElement; index: number; frames: number }
/** The pictures the timeline showed over one stretch, in even slots. `full` is the whole timeline, however long it is now. */
export interface ShownStrip { from: number; span: number; full: boolean; stills: ShownStill[] }

/** The whole timeline's strip, and the last few it was zoomed to. */
const KEPT_STRIPS = 8;

export function keepStrip(strips: readonly ShownStrip[], strip: ShownStrip): ShownStrip[] {
  const others = strips.filter(s => strip.full ? !s.full : s.full || s.from !== strip.from || s.span !== strip.span);
  if (others.length >= KEPT_STRIPS) others.splice(others.findIndex(s => !s.full), 1);
  return [...others, strip];
}

/** Every slot with a picture: one that never landed takes its neighbour's. */
export function fillSlots(slots: readonly (ShownStill | undefined)[]): ShownStill[] {
  const filled: (ShownStill | undefined)[] = [...slots];
  for (let i = 1; i < filled.length; i++) filled[i] ??= filled[i - 1];
  for (let i = filled.length - 2; i >= 0; i--) filled[i] ??= filled[i + 1];
  return filled.filter(still => still !== undefined);
}

/**
 * Draws the pictures shown so far where they are in `view`, so the strip moves with a zoom instead of emptying until
 * the new stretch's own pictures land. Pictures keep their size: a slot that widens repeats its own, and one that
 * narrows crops it, then gives way to a wider strip's under it. The widest strip reaches both ends, so none is bare.
 */
export function drawStrips(ctx: CanvasRenderingContext2D, width: number, height: number,
  view: { from: number; span: number }, strips: readonly ShownStrip[]) {
  ctx.clearRect(0, 0, width, height);
  const end = view.from + view.span;
  const ordered = [...strips].sort((a, b) => b.span - a.span);
  ordered.forEach((strip, depth) => {
    const { stills } = strip;
    const slot = strip.span / stills.length / view.span * width;
    const atRest = width / stills.length;
    const left = Math.max(strip.from, view.from), right = Math.min(strip.from + strip.span, end);
    if (depth > 0 && right <= left) return;
    const backed = ordered.slice(0, depth).some(s => s.span > strip.span && s.from <= left && s.from + s.span >= right);
    ctx.globalAlpha = backed ? Math.max(0, Math.min(1, (slot / atRest - .7) / .15)) : 1;
    if (!ctx.globalAlpha) return;
    const origin = (strip.from - view.from) / view.span * width;
    stills.forEach((still, i) => {
      const { img, index, frames } = still;
      const frameWidth = ("naturalWidth" in img ? img.naturalWidth : img.width) / frames;
      const frameHeight = "naturalHeight" in img ? img.naturalHeight : img.height;
      if (!frameWidth || !frameHeight) return;
      const a = depth === 0 && i === 0 ? 0 : Math.max(0, origin + i * slot);
      // Half a pixel under the next slot, so no seam shows between them.
      const b = depth === 0 && i === stills.length - 1 ? width : Math.min(width, origin + (i + 1) * slot + .5);
      if (b <= a) return;
      // The size the picture has in its slot at rest. A wider slot repeats it from its left edge, where the pictures a
      // zoom in brings will be too, and a narrower one keeps its middle.
      const scale = Math.max(atRest / frameWidth, height / frameHeight);
      const wide = frameWidth * scale;
      const first = origin + i * slot + Math.min(0, (slot - wide) / 2);
      for (let copy = Math.floor((a - first) / wide); first + copy * wide < b; copy++) {
        const x = first + copy * wide;
        const from = Math.max(a, x), to = Math.min(b, x + wide);
        if (to <= from) continue;
        ctx.drawImage(img, index * frameWidth + (from - x) / scale, (frameHeight - height / scale) / 2, (to - from) / scale, height / scale,
          from, 0, to - from, height);
      }
    });
  });
  ctx.globalAlpha = 1;
}

/** Take just the pixels into a background tab. Retaining the strip's image nodes
 * would also retain the detached workspace, its media elements and event handlers. */
export function snapshotStrip(strip: ShownStrip, aspect: number): ShownStrip | undefined {
  const frames = strip.stills.length;
  if (!frames) return;
  const canvas = document.createElement("canvas");
  const width = Math.max(1, Math.min(160, Math.floor(2048 / frames)));
  canvas.width = width * frames;
  canvas.height = Math.max(1, Math.min(120, Math.round(width / aspect)));
  const context = canvas.getContext("2d");
  if (!context) return;
  try { drawStrips(context, canvas.width, canvas.height, strip, [strip]); }
  catch { return; } // WebKit may have already released a decoded picture.
  return { ...strip, stills: strip.stills.map((_, index) => ({ img: canvas, frames, index })) };
}
