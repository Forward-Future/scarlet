import { spawn } from "node:child_process"; import { createHash } from "node:crypto"; import { readFileSync, readdirSync, statSync } from "node:fs"; import { join } from "node:path";
const [dir, ffmpeg, seconds, atOnce, only, ...extra] = process.argv.slice(2), W = 640, H = 360, end = Date.now() + Number(seconds) * 1000;
const kinds = readdirSync(dir).filter(k => statSync(join(dir, k)).isDirectory() && (only === "all" || only.split(",").includes(k)));
const first = {}, runs = {}, odd = {}, narrow = {}, both = {};
const draw = kind => new Promise(done => {
  const args = JSON.parse(readFileSync(join(dir, kind, "args.json"))).map(x => x === "GRAPH" ? join(dir, kind, "graph.txt") : x === "SOURCE" ? join(dir, "resized.mp4") : x);
  const p = spawn(ffmpeg, ["-v", "verbose", ...extra, ...args, "-pix_fmt", "gray", "-f", "rawvideo", "-"], { windowsHide: true }), out = [], err = [];
  p.stdout.on("data", d => out.push(d)); p.stderr.on("data", d => err.push(d)); p.on("close", code => done({ code, out: Buffer.concat(out), err: Buffer.concat(err).toString() }));
});
let i = 0;
await Promise.all(Array.from({ length: Number(atOnce) }, async () => {
  while (Date.now() < end) {
    const kind = kinds[i++ % kinds.length], { code, out, err } = await draw(kind); runs[kind] = (runs[kind] ?? 0) + 1;
    const frames = Array.from({ length: Math.floor(out.length / (W * H)) }, (_, n) => out.subarray(n * W * H, (n + 1) * W * H)), sums = frames.map(f => createHash("md5").update(f).digest("hex"));
    const was = first[kind] ??= { sums, frames };
    const differ = sums.length !== was.sums.length ? ["count " + sums.length] : sums.flatMap((s, n) => s === was.sums[n] ? [] : [n]);
    const sizes = [...err.matchAll(/w:(\d+) h:(\d+) pix/g)].map(m => m[1] + 'x' + m[2]), later = kind.endsWith('false') && sizes.some(s => s !== '640x360');
    if (later) narrow[kind] = (narrow[kind] ?? 0) + 1; if (later && differ.length) both[kind] = (both[kind] ?? 0) + 1;
    if (!differ.length && !code) continue;
    odd[kind] = (odd[kind] ?? 0) + 1;
    const at = (f, x) => f ? f[(H / 2) * W + x] : "-";
    if (odd[kind] <= 6) console.log("ODD", kind, "run", runs[kind], "code", code, "frames", differ.join(","), differ.slice(0, 4).map(n => typeof n === "number" ? `#${n}: ${[40, 320, 600].map(x => at(was.frames[n], x)).join("/")} -> ${[40, 320, 600].map(x => at(frames[n], x)).join("/")}` : "").join("; "), "sizes", sizes.join(" "), code ? err.slice(-300) : "");
  }
}));
for (const k of kinds) console.log("TOTAL", k, runs[k] ?? 0, "odd", odd[k] ?? 0, "expected-later-size", narrow[k] ?? 0, "of-which-odd", both[k] ?? 0);
