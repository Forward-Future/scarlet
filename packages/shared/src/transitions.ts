/** Imported global custom video transition packs (transparent swipes, light leaks, film burns, luma wipe masks). */
import { z } from "zod/v3";
import { Id, TransitionPackMode } from "@scarlet/timeline";

export const TransitionPack = z.object({
  id: Id,
  name: z.string().min(1).max(120),
  fileName: z.string().min(1).max(260),
  /** Relative filename inside the global transitions directory. */
  path: z.string().min(1),
  /** How the clip composites across a cut: transparent alpha overlay, black-and-white luma matte, or screen blend. */
  mode: TransitionPackMode,
  /** Seconds. */
  duration: z.number().positive(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  hasAlpha: z.boolean().default(false),
  size: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
});
export type TransitionPack = z.infer<typeof TransitionPack>;
