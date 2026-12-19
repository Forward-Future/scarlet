import { mkdtemp, writeFile } from "node:fs/promises"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline"; import { buildFilterGraph } from "./graph.js"; import { resolveFfmpeg, runCapture } from "./exec.js";
const say = (...a: unknown[]) => process.stderr.write(a.join(" ") + "\n");
function apart(a: Buffer, b: Buffer, from = 0, to = a.length) {
  let most = 0, n = 0; const over = { 0: 0, 1: 0, 4: 0, 16: 0, 64: 0 } as Record<number, number>;
  for (let i = from; i < to; i++) { const d = Math.abs(a[i]! - b[i]!); n++; most = Math.max(most, d); for (const k of [0, 1, 4, 16, 64]) if (d > k) over[k]!++; }
  return `lengths ${a.length}/${b.length}, most ${most}, over ` + Object.entries(over).map(([k, v]) => `${k}: ${v} (${(100 * v / n).toFixed(3)}%)`).join(", ");
}
it("looks", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "look-")), run = async (...a: string[]) => { const r = await runCapture(resolveFfmpeg(), ["-hide_banner", "-y", ...a]); if (r.code) say(r.stderr.slice(-800)); return r; };
  const ff = async (...a: string[]) => (await run("-loglevel", "error", ...a)).stdout;
  await ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=10:d=1,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", join(dir, "camera.mp4"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(dir, "take.mp4"));
  for (const [file, w, h] of [["camera.mp4", 640, 360], ["take.mp4", 320, 180]] as const) {
    const plane = w * h, read = (n: string, ...hw: string[]) => ff(...hw, "-i", join(dir, file), "-vf", `select='eq(n,${n})'`, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
    for (const n of ["0", "7"]) {
      const cpu = await read(n), chip = await read(n, "-hwaccel", "videotoolbox"), again = await read(n, "-hwaccel", "videotoolbox");
      say(`\n${file} picture ${n}: luma`, apart(cpu, chip, 0, plane), `\n  colour`, apart(cpu, chip, plane), `\n  the chip twice`, apart(chip, again));
      if (n === "0") for (let y = 40; y < 44; y++) say("  row", y, "cpu", [...cpu.subarray(y * w + 100, y * w + 116)].join(" "), "| chip", [...chip.subarray(y * w + 100, y * w + 116)].join(" "));
    }
    const said = await run("-loglevel", "debug", "-hwaccel", "videotoolbox", "-i", join(dir, file), "-frames:v", "1", "-f", "null", "-");
    say(said.stderr.split("\n").filter(l => /videotoolbox|hwaccel|nv12|hwdownload|hw_frames|Failed|fallback|software/i.test(l) && !/Pixel formats/.test(l)).slice(0, 14).join("\n"));
  }
  const project = createProject("Color", { width: 640, height: 360, fps: 10 });
  project.media.push({ id: "m", kind: "video", name: "Camera", path: "camera.mp4", width: 640, height: 360, fps: 10, hasAlpha: false, originalPlaybackType: 'video/mp4; codecs="avc1.64001e"' });
  const timeline = emptyTimeline(project.id);
  for (const params of [{ exposure: .8, qualifier: { luma: [0, .3] } }, { exposure: .8 }, {}]) {
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [{ type: "grade", enabled: true, params } as never] })];
    const out: Buffer[] = [];
    for (const decoder of [undefined, "videotoolbox"] as const) {
      const g = await buildFilterGraph(project, timeline, { start: 0, end: .5 }, { mediaRoot: dir, tempDir: dir, pictureOnly: true, decoder });
      if (decoder && params.qualifier) say("\n" + g.args.join(" ").slice(0, 300) + "\n" + g.graph.slice(0, 1200));
      out.push(await ff(...g.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")); await g.cleanup();
    }
    say("grade", JSON.stringify(params), apart(out[0]!, out[1]!));
  }
  await writeFile(join(dir, "done"), "");
});
