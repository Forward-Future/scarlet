import { inflateSync } from "node:zlib";
import { pngImage, unfilterRow } from "./png.js";

// Measure the laid-out runs, including separate fragments of mixed-direction text.
// Only the inspection page hides its glyphs, leaving the actual painted backing for sampling.
export const measureText = String.raw`(() => {
  const issues = [], runs = [], range = document.createRange();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const label = el => (el.id ? "#" + el.id : el.localName + " " + el.textContent.trim()).slice(0, 60);
  const ctx = document.createElement("canvas").getContext("2d");
  let node;
  while ((node = walker.nextNode()) && runs.length < 100) {
    const el = node.parentElement;
    if (!node.data.trim() || !el || !el.checkVisibility({opacityProperty:true, visibilityProperty:true})) continue;
    const style = getComputedStyle(el), name = label(el);
    range.selectNodeContents(node);
    const boxes = [...range.getClientRects()].filter(b => b.width && b.height);
    if (!boxes.length) continue;
    const size = parseFloat(style.fontSize);
    const multi = boxes.some(b => Math.abs(b.top - boxes[0].top) > size / 2);
    const report = what => issues.push(name + ": " + what);
    if (multi && node.length < 4096) {
      for (const m of node.data.matchAll(/[([{«“]\s*\S|\S\s*[)\]}»”.,،؛؟!]/gu)) {
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const parts = [...range.getClientRects()];
        if (parts.some(b => Math.abs(b.top - parts[0].top) > size / 2)) {
          report("punctuation separated from its word"); break;
        }
      }
    }
    let opacity = 1, overflow = false, collision = false, wrapped = false;
    for (let a = el; a; a = a.parentElement) {
      const s = getComputedStyle(a), box = a.getBoundingClientRect();
      opacity *= Number(s.opacity);
      if (s.display === "inline" || !box.width || !box.height) continue;
      if (multi && box.height < 2 * size) wrapped = true;
      if (boxes.some(b => b.left < box.left - 1 || b.right > box.right + 1 ||
        ((multi || s.overflowY !== "visible") && (b.top < box.top - 2 || b.bottom > box.bottom + 2)))) overflow = true;
      const parent = a.parentElement;
      if (parent && /flex|grid/.test(getComputedStyle(parent).display)) {
        for (const sibling of parent.children) {
          if (sibling === a) continue;
          const r = sibling.getBoundingClientRect();
          if (boxes.some(b => Math.min(b.right,r.right) - Math.max(b.left,r.left) > 1 &&
            Math.min(b.bottom,r.bottom) - Math.max(b.top,r.top) > 1)) collision = true;
        }
      }
    }
    if (wrapped) report("text wraps in a single-line box");
    if (overflow) report("text extends outside its container");
    if (collision) report("text overlaps a neighbouring item");
    ctx.clearRect(0,0,1,1);
    ctx.fillStyle = style.webkitTextFillColor || style.color;
    ctx.fillRect(0,0,1,1);
    const color = Array.from(ctx.getImageData(0,0,1,1).data);
    color[3] *= opacity;
    const points = boxes.slice(0,8).flatMap(b => [.2,.5,.8].map(t => [b.x+b.width*t,b.y+b.height/2]));
    runs.push({name, color, large: size >= 24 || (size >= 18.667 && Number(style.fontWeight) >= 700), points});
  }
  const hide = document.createElement("style");
  hide.textContent = "* { -webkit-text-fill-color: transparent !important; text-shadow:none !important }";
  document.head.append(hide);
  window.__restoreText = () => hide.remove();
  return {issues: [...new Set(issues)].slice(0,12), runs};
})()`;

export type TextSample = { issues: string[]; runs: {
  name: string; large: boolean; color: [number, number, number, number]; points: [number, number][];
}[] };

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126 * r! + .7152 * g! + .0722 * b!;
}

export function textContrast(png: Buffer, scale: number, runs: TextSample["runs"]) {
  const { width, height, colorType, idat } = pngImage(png);
  const channels = colorType === 6 ? 4 : 3;
  const rows = new Map<number, { x: number; index: number }[]>();
  runs.forEach(({ points }, index) => {
    for (const [left, top] of points) {
      const x = Math.floor(left * scale), y = Math.floor(top * scale);
      if (x >= 0 && x < width && y >= 0 && y < height) rows.set(y, [...(rows.get(y) ?? []), { x, index }]);
    }
  });
  const raw = inflateSync(Buffer.concat(idat)), stride = width * channels;
  let prior = new Uint8Array(stride), row = new Uint8Array(stride);
  const ratios = runs.map(() => Infinity);
  for (let y = 0; y < height && rows.size; y++) {
    const start = y * (stride + 1);
    unfilterRow(raw.subarray(start, start + stride + 1), prior, channels, row);
    for (const { x, index } of rows.get(y) ?? []) {
      const offset = x * channels;
      // Transparent backing depends on the footage underneath.
      if (channels === 4 && row[offset + 3] !== 255) continue;
      const { color } = runs[index]!;
      const bg = Array.from(row.subarray(offset, offset + 3));
      const a = luminance(bg), b = luminance(bg.map((v, i) => v + (color[i]! - v) * color[3] / 255));
      ratios[index] = Math.min(ratios[index]!, (Math.max(a,b) + .05) / (Math.min(a,b) + .05));
    }
    rows.delete(y);
    [prior, row] = [row, prior];
  }
  return runs.flatMap(({ name, large }, i) => ratios[i]! < (large ? 3 : 4.5)
    ? [`${name}: sampled text contrast ${ratios[i]!.toFixed(2)}:1 (AA ${large ? 3 : 4.5}:1)`] : []);
}
