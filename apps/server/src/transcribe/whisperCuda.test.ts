import { afterEach, expect, it, vi } from "vitest";
import { selectWhisperGpu, whisperCudaDevice } from "./whisperCuda.js";

afterEach(() => vi.unstubAllEnvs());

it("selects the CUDA UUID with the most free memory and ignores missing readings", () => {
  expect(selectWhisperGpu("GPU-aa, 491, Display\nGPU-bb, 218000, Compute\nGPU-cc, N/A, Other")?.uuid).toBe("GPU-bb");
  expect(selectWhisperGpu("N/A, 32000, Other")).toBeUndefined();
});

it("keeps explicit CUDA visibility and Whisper device order intact", async () => {
  vi.stubEnv("CUDA_VISIBLE_DEVICES", "1,0");
  expect(await whisperCudaDevice()).toBeUndefined();
  vi.stubEnv("CUDA_VISIBLE_DEVICES", undefined);
  vi.stubEnv("WHISPER_ARG_DEVICE", "1");
  expect(await whisperCudaDevice()).toBeUndefined();
});
