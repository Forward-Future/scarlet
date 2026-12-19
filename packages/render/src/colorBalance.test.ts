import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { balancePixel, colorBalanceFilter, type ColorBalance } from "./colorBalance.js";
import { resolveFfmpeg } from "./exec.js";

const balance: ColorBalance = { shadows: [0.1, -0.02, -0.12], midtones: [0.2, 0.05, -0.15], highlights: [0.12, 0, -0.1] };

/** The colours, each a whole row, after an FFmpeg filter at 16 bits. */
function through(filter: string, colors: number[][]) {
  const width = 16, count = width * colors.length;
  const input = new Uint16Array(3 * count);
  [1, 2, 0].forEach((channel, plane) => colors.forEach((rgb, y) => input.fill(Math.round(rgb[channel]! * 65535), plane * count + y * width, plane * count + (y + 1) * width)));
  const raw = execFileSync(resolveFfmpeg(), ["-v", "error", "-f", "rawvideo", "-pix_fmt", "gbrp16le", "-s", `${width}x${colors.length}`, "-i", "pipe:0",
    "-vf", `${filter},format=gbrp16le`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { input: new Uint8Array(input.buffer) });
  const output = new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
  return colors.map((_, y) => [2, 0, 1].map(plane => output[plane * count + y * width + 5]! / 65535));
}

describe("colour balance", () => {
  const colors: number[][] = [];
  for (let r = 0; r <= 10; r++) for (let g = 0; g <= 10; g++) for (let b = 0; b <= 10; b++) colors.push([r, g, b].map(x => x / 10));
  const [rs, gs, bs] = balance.shadows, [rm, gm, bm] = balance.midtones, [rh, gh, bh] = balance.highlights;
  const ffmpeg = `colorbalance=rs=${rs}:gs=${gs}:bs=${bs}:rm=${rm}:gm=${gm}:bm=${bm}:rh=${rh}:gh=${gh}:bh=${bh}:pl=true`;
  const chroma = (rgb: readonly number[]) => Math.max(...rgb) - Math.min(...rgb);

  it("moves a colour as FFmpeg does, and keeps the colours FFmpeg turns grey", () => {
    let same = 0, grey = 0;
    through(ffmpeg, colors).forEach((theirs, i) => {
      const ours = balancePixel(balance, colors[i]!);
      if (chroma(theirs) < 0.001 && chroma(ours) > 0.01) { grey++; return; }
      same++;
      ours.forEach((x, c) => expect(Math.abs(x - theirs[c]!), `${colors[i]}`).toBeLessThan(0.001));
    });
    expect(same).toBeGreaterThan(700);
    expect(grey).toBeGreaterThan(200);
  });

  it("gives FFmpeg the same in a table", () => {
    const drawn = through(colorBalanceFilter(balance, { mediaRoot: "/", warn: () => {} }), colors);
    drawn.forEach((rgb, i) => rgb.forEach((x, c) => expect(Math.abs(x - balancePixel(balance, colors[i]!)[c]!), `${colors[i]}`).toBeLessThan(0.008)));
  });

  it("keeps a deep red red when it is warmed a little", () => {
    const [red, green, blue] = balancePixel({ shadows: [0.03, 0, -0.03], midtones: [0.04, 0, -0.04], highlights: [0.03, 0, -0.03] }, [0.5, 0.1, 0.02]);
    expect(red).toBeGreaterThan(0.5);
    expect(green).toBeLessThan(0.12);
    expect(blue).toBeLessThan(0.02);
  });
});
