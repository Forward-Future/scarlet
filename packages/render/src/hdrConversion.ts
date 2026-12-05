import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HdrTransfer } from "./hdr.js";
import { escapeFilterPath } from "./filterPath.js";

type Transfer = HdrTransfer | "sdr";
type RGB = [number, number, number];

export function transferTag(transfer: Transfer) {
  return transfer === "hlg" ? "arib-std-b67" : transfer === "pq" ? "smpte2084" : "bt709";
}

// ITU-R BT.2100. Work in display light (cd/m²), with a 1000-nit HLG display and 203-nit SDR graphics white.
const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
const m1 = 2610 / 16384, m2 = 2523 / 32, c1 = 3424 / 4096, c2 = 2413 / 128, c3 = 2392 / 128;
const luma = ([r, g, b]: RGB) => 0.2627 * r + 0.678 * g + 0.0593 * b;

function decode(x: number, source: Transfer) {
  if (source === "sdr") return 203 * x ** 2.4;
  if (source === "hlg") return x <= 0.5 ? x * x / 3 : (Math.exp((x - c) / a) + b) / 12;
  const y = x ** (1 / m2);
  return 10000 * (Math.max(y - c1, 0) / (c2 - c3 * y)) ** (1 / m1);
}

function convert(rgb: RGB, source: Transfer, target: Transfer) {
  let [r, g, blue] = rgb;
  if (source === "hlg" && target === "sdr") {
    // Match FFmpeg zscale's approximate-gamma path, which applies the display exponent per channel.
    r = 1000 * r ** 1.2;
    g = 1000 * g ** 1.2;
    blue = 1000 * blue ** 1.2;
  } else if (source === "hlg") {
    const gain = 1000 * luma(rgb) ** 0.2;
    r *= gain;
    g *= gain;
    blue *= gain;
  } else if (source === "sdr") {
    // Linear BT.709 to BT.2020.
    r = 0.627404 * rgb[0] + 0.329283 * rgb[1] + 0.043313 * rgb[2];
    g = 0.069097 * rgb[0] + 0.91954 * rgb[1] + 0.011363 * rgb[2];
    blue = 0.016391 * rgb[0] + 0.088013 * rgb[1] + 0.895596 * rgb[2];
  }
  if (target === "sdr") {
    // Linear BT.2020 to BT.709, then the same Möbius roll-off as the zscale path.
    const light = [
      1.660491 * r - 0.587641 * g - 0.07285 * blue,
      -0.12455 * r + 1.1329 * g - 0.00835 * blue,
      -0.018151 * r - 0.100579 * g + 1.11873 * blue,
    ].map(v => Math.max(0, v / 100));
    const peak = Math.max(...light);
    // A unit-slope join at 0.3 and SDR white at 10 (1000 nits). Use one gain to preserve hue.
    const delta = Math.max(0, peak - 0.3);
    const gain = delta ? (0.3 + delta / (1 + delta * (1 / 0.7 - 1 / 9.7))) / peak : 1;
    return light.map(v => Math.min(1, v * gain) ** (1 / 2.4));
  }
  if (target === "pq") return [r, g, blue].map(v => {
    const y = (v / 10000) ** m1;
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2;
  });
  const gain = Math.max(1e-12, luma([r, g, blue]) / 1000) ** (-1 / 6) / 1000;
  return [r, g, blue].map(v => {
    const y = Math.min(1, v * gain);
    return y <= 1 / 12 ? Math.sqrt(3 * y) : a * Math.log(12 * y - b) + c;
  });
}

let directory: string | undefined;
function conversionFile(source: Transfer, target: Transfer) {
  // One private directory per engine. Synchronous publication keeps two simultaneous requests from reading a partial LUT.
  if (!directory || !existsSync(directory)) {
    const created = mkdtempSync(join(tmpdir(), "scarlet-hdr-"));
    directory = created;
    process.once("exit", () => {
      try { rmSync(created, { recursive: true, force: true }); } catch { /* The OS can clear a busy temporary file. */ }
    });
  }
  const file = join(directory, source + "-" + target + ".cube");
  if (existsSync(file)) return file;
  const size = 33;
  const values = Array.from({ length: size }, (_, i) => decode(i / (size - 1), source));
  const lines = ["LUT_3D_SIZE " + size];
  for (const blue of values) for (const green of values) for (const red of values) {
    lines.push(convert([red, green, blue], source, target).map(x => x.toFixed(7)).join(" "));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

/** Convert only differing transfers. Keep alpha for overlays, and specify the YUV matrix on both sides of RGB. */
export function convertTransfer(source: Transfer, target: Transfer, alpha = false): string[] {
  if (source === target) return [];
  const matrix = target === "sdr" ? "bt709" : "bt2020nc";
  const primaries = target === "sdr" ? "bt709" : "bt2020";
  return [
    source === "sdr" ? "scale=out_range=pc" : "scale=in_color_matrix=bt2020:out_range=pc",
    alpha ? "format=gbrap16le" : "format=gbrp16le",
    "lut3d=file=" + escapeFilterPath(conversionFile(source, target)) + ":interp=tetrahedral",
    "setparams=color_primaries=" + primaries + ":color_trc=" + transferTag(target),
    "scale=out_color_matrix=" + (target === "sdr" ? "bt709" : "bt2020") + ":out_range=tv",
    target === "sdr" ? "format=yuv420p" : alpha ? "format=yuva420p10le" : "format=yuv420p10le",
    "setparams=range=tv:colorspace=" + matrix + ":color_primaries=" + primaries + ":color_trc=" + transferTag(target),
  ];
}
