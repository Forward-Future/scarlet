/** One picture of a strip: a whole image, or one frame of a sheet of them side by side. */
export interface ShownStill { img: HTMLImageElement; index: number; frames: number }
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
      const frameWidth = img.naturalWidth / frames, frameHeight = img.naturalHeight;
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
