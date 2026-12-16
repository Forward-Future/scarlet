import { execFile } from "node:child_process";
import { promisify } from "node:util";

// CUDA ordinals can differ from nvidia-smi's. Pin only the Whisper child, by UUID.
export function selectWhisperGpu(list: string) {
  let best: { uuid: string; free: number; name: string } | undefined;
  for (const line of list.split("\n")) {
    const [uuid = "", memory, name] = line.split(",").map(value => value.trim());
    const free = Number(memory);
    if (!name || !/^GPU-[a-f0-9-]+$/i.test(uuid) || !memory || !Number.isFinite(free)) continue;
    if (!best || free > best.free) best = { uuid, free, name };
  }
  return best;
}

let selection: Promise<string | undefined> | undefined;

export async function whisperCudaDevice(log?: (message: string) => void) {
  if (process.env.CUDA_VISIBLE_DEVICES !== undefined || process.env.WHISPER_ARG_DEVICE !== undefined) return;
  // Keep warmed helpers on the same device. If the utility is absent CUDA still has its own default.
  return selection ??= promisify(execFile)("nvidia-smi",
    ["--query-gpu=uuid,memory.free,name", "--format=csv,noheader,nounits"], { timeout: 2500 })
    .then(({ stdout }) => {
      const gpu = selectWhisperGpu(stdout);
      if (gpu) log?.(`[whisper] Selected ${gpu.name} for CUDA (${gpu.free} MiB free).`);
      return gpu?.uuid;
    }).catch(() => undefined);
}
