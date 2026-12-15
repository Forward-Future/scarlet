// macOS/Linux. Build both versions first. SCARLET_CHROME selects the headless browser.
// node packages/render/bench/graphic-memory.mjs <baseline render dist directory> [pairs]
// Each render has a fresh Node process. Summed RSS can count shared pages more than once.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveFfmpeg, resolveFfprobe } from "../dist/exec.js";

const run = promisify(execFile);

async function measure(dist, html, output) {
  const job = run(process.execPath, [import.meta.filename, "--draw", dist, html, output]);
  const child = job.child;
  const encoder = basename(resolveFfmpeg());
  let jobKiB = 0, ffmpegKiB = 0;
  async function sample() {
    while (child.exitCode === null && child.signalCode === null) {
      const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,rss=,comm="], { maxBuffer: 4 * 1024 * 1024 });
      const children = new Map();
      for (const line of stdout.trim().split("\n")) {
        const [pid, parent, rss, ...name] = line.trim().split(/\s+/);
        if (!children.has(+parent)) children.set(+parent, []);
        children.get(+parent).push({ pid: +pid, rss: +rss, name: basename(name.join(" ")) });
      }
      let jobTotal = 0, ffmpeg = 0;
      function visit(parent) {
        for (const row of children.get(parent) ?? []) {
          if (parent === process.pid && row.pid !== child.pid) continue;
          jobTotal += row.rss;
          if (row.name === encoder) ffmpeg += row.rss;
          visit(row.pid);
        }
      }
      visit(process.pid);
      jobKiB = Math.max(jobKiB, jobTotal);
      ffmpegKiB = Math.max(ffmpegKiB, ffmpeg);
      await delay(100);
    }
  }
  const [{ stdout }] = await Promise.all([job, sample()]);
  assert(ffmpegKiB > 0, "The sample missed the encoders");
  return { ...JSON.parse(stdout), jobPeakMiB: Math.round(jobKiB / 1024), ffmpegPeakMiB: Math.round(ffmpegKiB / 1024) };
}

if (process.argv[2] === "--draw") {
  const [, , , dist, htmlFile, output] = process.argv;
  const { renderGraphic } = await import(pathToFileURL(join(dist, "graphic.js")));
  const { frames, drawn, elapsedMs, output: movie } = await renderGraphic({
    htmlFile, width: 3840, height: 2160, fps: 30, duration: 4, pages: 2, autoFormat: true, output,
  });
  console.log(JSON.stringify({ frames, drawn, elapsedMs, movie }));
} else {
  assert(process.argv[2], "Supply the baseline render dist directory");
  const builds = { baseline: resolve(process.argv[2]), current: resolve(import.meta.dirname, "../dist") };
  const pairs = Number(process.argv[3] ?? 1);
  assert(Number.isSafeInteger(pairs) && pairs > 0);
  const dir = await mkdtemp(join(tmpdir(), "scarlet-graphic-memory-"));
  try {
    for (const format of ["mov", "mp4"]) {
      const html = join(dir, "graphic.html");
      await writeFile(html, `<!doctype html><html style="background:${format === "mov" ? "transparent" : "#46585c"}"><body style="margin:0">
        <div id="b" style="position:absolute;top:40%;left:12%;font:bold 124px Arial,sans-serif;color:white;background:linear-gradient(135deg,#903ae7a0,#401fb4f0);padding:70px;border-radius:40px">Research update</div>
        <div style="position:absolute;left:4%;width:16%;top:10%;height:12%;background:white;opacity:.08"></div>
        <script>window.scarletSeek = t => {
          const el = document.getElementById("b");
          el.style.transform = "translateX(" + Math.round(t * 240) + "px)";
          el.style.opacity = 0.5 + Math.round((Math.sin(2 * Math.PI * t) + 1) * 25) / 100;
        };</script></body></html>`);
      for (let i = 0; i < pairs; i++) {
        const order = Object.entries(builds), files = {};
        for (const [build, dist] of i % 2 ? order.reverse() : order) {
          const { movie, ...stats } = await measure(dist, html, join(dir, build + ".mov"));
          files[build] = join(dir, build + "." + format);
          assert.equal(movie, files[build]);
          const { stdout } = await run(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-count_packets",
            "-show_entries", "stream=width,height,nb_read_packets,r_frame_rate", "-of", "csv=p=0", movie]);
          assert.equal(stdout.trim(), "3840,2160,30/1,120");
          console.log(JSON.stringify({ format, pair: i + 1, build, ...stats }));
        }
        if (format === "mov") {
          // Of the pictures, not the packets: the same ones can be packed in more than one way.
          const hash = async file => (await run(resolveFfmpeg(), ["-v", "error", "-i", file, "-f", "hash", "-"])).stdout;
          assert.equal(await hash(files.baseline), await hash(files.current), "ProRes pictures changed");
        } else {
          const { stderr } = await run(resolveFfmpeg(), ["-hide_banner", "-i", files.baseline, "-i", files.current,
            "-filter_complex", "[0:v][1:v]psnr", "-f", "null", "-"]);
          const score = stderr.match(/PSNR .*average:([\d.]+|inf)/)?.[1];
          assert(score && (score === "inf" || Number(score) > 50), "Opaque renders differ: " + score);
          console.log(JSON.stringify({ format, pair: i + 1, averagePSNR: score }));
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
