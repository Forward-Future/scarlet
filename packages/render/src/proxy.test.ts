import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import * as probe from "./probe.js";
import { makeProxy } from "./proxy.js";

it("takes the requested checkpoint next, keeps completed work and assembles in source order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-chunk-order-"));
  const times: number[] = [];
  let manifest: string | undefined;
  let demand: number | undefined;
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, duration: 1800, width: 3840, height: 2160,
    previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    if (args.includes("-ss")) {
      times.push(Number(args[args.indexOf("-ss") + 1]));
      if (times.length === 1) demand = 901;
      if (times.length === 2) demand = 0; // Already there. Don't encode twice.
    } else manifest = await readFile(args[args.indexOf("-i") + 1]!, "utf8");
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    await makeProxy("source.mp4", join(dir, "copy.mp4"), {
      checkpointDir: dir, height: 540, hwaccel: "none",
      takePriorityTime: () => { const time = demand; demand = undefined; return time; },
    });
    expect(times.indexOf(900) + 1).toBe(2);
    expect(times).toHaveLength(60);
    expect(new Set(times).size).toBe(times.length);
    expect(manifest?.match(/^file .+$/gm)).toEqual(Array.from({ length: 60 }, (_, i) => "file " + i + ".mp4"));
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
