import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { renderLog, resolveFfmpeg, runCapture } from "./exec.js";
import { contactSheet } from "./inspection.js";
import { extractFrame } from "./frame.js";
import { cudaDecodes, forgetCudaFormats, mediaFormatFields, probeMedia } from "./probe.js";

/** What an NVIDIA GPU before the RTX 50 series says of a camera's 4:2:2 10-bit H.264 (2026-11-29). */
const REFUSED = "[vf#0:0 @ 0x1] Impossible to convert between the formats supported by the filter 'graph -1 input from stream 0:0' and the filter 'auto_scale_0'\n"
  + "[out#0/image2 @ 0x2] Nothing was written into output file, because at least one of its streams received no packets.\n";

let dir: string;
let lines: string[];
beforeEach(async () => {
  forgetCudaFormats();
  dir = await mkdtemp(join(tmpdir(), "scarlet-cuda-formats-"));
  lines = [];
  renderLog.log = line => { if (line.includes("gpu_decode_off")) lines.push(line); };
});
afterEach(async () => {
  vi.restoreAllMocks();
  renderLog.log = undefined;
  forgetCudaFormats();
  await rm(dir, { recursive: true, force: true });
});

/** Every CUDA read is refused as that GPU refuses it; `alsoCpu` refuses the CPU's too, as a damaged file does. */
function refuseCuda(alsoCpu = false) {
  const capture = exec.runCapture;
  return vi.spyOn(exec, "runCapture").mockImplementation((bin, args, opts) => args.includes("cuda") || (alsoCpu && args.includes("-i") && !/ffprobe/.test(bin))
    ? Promise.reject(new exec.FfmpegError("ffmpeg exited with code 234", bin, args, 234, REFUSED))
    : capture(bin, args, opts));
}

async function clip(name: string, pixFmt: string) {
  const file = join(dir, name);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2",
    "-c:v", "libx264", "-pix_fmt", pixFmt, "-threads", "1", file]);
  return file;
}

/** How many times `job` asked CUDA to decode, as the stand-in for the refusing GPU saw. */
const cudaTries = async <T>(spy: ReturnType<typeof refuseCuda>, job: () => Promise<T>) => {
  const before = spy.mock.calls.filter(call => call[1].includes("cuda")).length;
  const result = await job();
  return { result, cuda: spy.mock.calls.filter(call => call[1].includes("cuda")).length - before };
};

it("tries CUDA once on a format it can't read, then reads that format on the CPU and says so once", async () => {
  const camera = await clip("camera.mp4", "yuv422p10le");
  const cpu = await extractFrame(camera, 1.2, { width: 320 });
  const spy = refuseCuda();
  const reasons: string[] = [];
  const onFallback = (reason: string) => { reasons.push(reason); };

  // The first read tries CUDA and is refused (once for each place it looks for the frame), then the CPU reads it.
  const first = await cudaTries(spy, () => extractFrame(camera, 1.2, { width: 320, decoder: "cuda", onFallback }));
  expect(first.result).toEqual(cpu);
  expect(first.cuda).toBeGreaterThan(0);
  // Every later read of that format goes straight to the CPU, frames and sheets alike, with nothing more said.
  expect(await cudaTries(spy, () => extractFrame(camera, 0.5, { width: 320, decoder: "cuda", onFallback }))).toMatchObject({ cuda: 0 });
  const sheet = { origin: 0, fps: 30, count: 4, mode: "uniform" as const };
  const plain = await contactSheet(camera, { start: 0.2, end: 1.7 }, sheet);
  expect(await cudaTries(spy, () => contactSheet(camera, { start: 0.2, end: 1.7 }, { ...sheet, decoder: "cuda", onFallback }))).toEqual({ result: plain, cuda: 0 });

  expect(reasons).toHaveLength(1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^\[media\] gpu_decode_off decoder=cuda why=failed codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=640 height=360 error="/);
  expect(lines[0]).toContain("Impossible to convert between the formats");
});

it("keeps trying CUDA on other formats, and turns nothing off for a file the CPU can't read either", async () => {
  const camera = await clip("camera.mp4", "yuv422p10le");
  const phone = await clip("phone.mp4", "yuv420p");
  const refuse = refuseCuda();
  await extractFrame(camera, 1.2, { width: 320, decoder: "cuda" });
  // A 4:2:0 file is another format: CUDA is still tried for it.
  expect((await cudaTries(refuse, () => extractFrame(phone, 1.2, { width: 320, decoder: "cuda" }))).cuda).toBeGreaterThan(0);
  expect(lines).toHaveLength(2);
  forgetCudaFormats();
  refuse.mockRestore();
  lines.length = 0;

  // Both reads fail: the file is the trouble, not the GPU, and CUDA stays on for its format.
  refuseCuda(true);
  await expect(extractFrame(camera, 1.2, { width: 320, decoder: "cuda" })).rejects.toThrow();
  expect(cudaDecodes({ videoCodec: "h264", videoProfile: "High 4:2:2", pixFmt: "yuv422p10le", width: 640, height: 360 })).toBe(true);
  expect(lines).toEqual([]);
});

it("never hands CUDA a codec no NVIDIA decoder reads, and names it once", async () => {
  const prores = { videoCodec: "prores", videoProfile: "HQ", pixFmt: "yuv422p10le", width: 3840, height: 2160 };
  expect(cudaDecodes(prores)).toBe(false);
  expect(cudaDecodes(prores)).toBe(false);
  expect(cudaDecodes({ videoCodec: "hevc", videoProfile: "Main 10", pixFmt: "yuv420p10le", width: 3840, height: 2160 })).toBe(true);
  expect(lines).toEqual(["[media] gpu_decode_off decoder=cuda why=codec codec=prores profile=HQ pix_fmt=yuv422p10le width=3840 height=2160"]);
});

it("names a file's format in fields its import's line can carry", async () => {
  const camera = await clip("camera.mp4", "yuv422p10le");
  expect(mediaFormatFields(await probeMedia(camera))).toMatch(
    /^codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=640 height=360 fps=30 mbps=\d+\.\d seconds=2\.0 container=mov,mp4,m4a,3gp,3g2,mj2$/);
});
