import type { SoundLevels } from "@scarlet/shared";
import type { Effect } from "@scarlet/timeline";
import { z } from "zod/v3";

export const noiseReductionOptions = z.object({
  targetLufs: z.number().finite().min(-70).max(-5).optional().describe("Planned integrated loudness, default -14 LUFS."),
  gainDb: z.number().finite().min(-120).max(120).optional().describe("Known total gain instead of targetLufs, 0 for no leveling."),
  targetRoomDbfs: z.number().finite().nonpositive().optional().describe("Room floor after leveling, default -62 dBFS."),
  targetHissDbfs: z.number().finite().nonpositive().optional().describe("Hiss floor after leveling, default -65 dBFS."),
  maxReductionDb: z.number().finite().min(0.01).max(97).optional().describe("Maximum reduction, default 18 dB."),
  headroomDb: z.number().finite().nonnegative().optional().describe("Noise peak allowance above the room floor, default 8 dB."),
}).strict().describe("Pass {} for a measured denoise effect on one mic. Your skill says which targets to use. Include speech and pauses. " +
  "source uses the same room and hiss measurements as mix_loudness. No edit is made. For timeline_propose, merge effect into the mic’s effects before leveling, preserving other effects and manual settings. " +
  "Null means the projected floors already meet both targets. remainingDb is the predicted shortfall at the cap. Verify with mix_loudness.");

const tenth = (n: number) => Math.round(n * 10) / 10;

/** At a constant gain the noise floor shifts by exactly that gain. Return an explicit,
 * editable filter for the requested target, never an automatic change to the timeline. */
export function measuredDenoise(source: SoundLevels | undefined, integratedLufs: number | null | undefined,
  opts: z.infer<typeof noiseReductionOptions>) {
  if (source?.roomToneDbfs == null || source.hissDbfs == null || source.speechDbfs == null) {
    return { source, unavailable: "No noise reading. Choose a mic range with speech and room tone." };
  }
  const gain = opts.gainDb ?? (integratedLufs != null && integratedLufs > -70 ? (opts.targetLufs ?? -14) - integratedLufs : undefined);
  if (gain === undefined) return { source, unavailable: "No integrated loudness. Choose a longer range with speech or supply gainDb." };
  const gainDb = tenth(gain);
  const requiredDb = tenth(Math.max(0, source.roomToneDbfs + gainDb - (opts.targetRoomDbfs ?? -62),
    source.hissDbfs + gainDb - (opts.targetHissDbfs ?? -65)));
  if (!requiredDb) return { source, gainDb, requiredDb, remainingDb: 0, effect: null };
  // Use the denoiser's actual dBFS limits. A floor at speech level cannot separate the two.
  const noiseFloor = tenth(Math.min(-20, Math.max(-80, source.roomToneDbfs + (opts.headroomDb ?? 8))));
  if (noiseFloor >= source.speechDbfs || noiseFloor < source.roomToneDbfs) {
    return { source, gainDb, requiredDb, unavailable: "No separate noise floor below speech. Choose a range with clear pauses." };
  }
  const amount = Math.min(opts.maxReductionDb ?? 18, Math.ceil(requiredDb));
  const effect: Effect = { type: "denoise", enabled: true, params: { amount, noiseFloor } };
  return { source, gainDb, requiredDb, remainingDb: tenth(Math.max(0, requiredDb - amount)), effect };
}
