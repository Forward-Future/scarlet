/** LUTs the editor saved for every project (.cube / .3dl colour looks and camera conversions). */
import { z } from "zod/v3";
import { Id } from "@scarlet/timeline";

export const SavedLut = z.object({
  id: Id,
  name: z.string().min(1).max(120),
  fileName: z.string().min(1).max(260),
  /** The file inside the library's LUT folder, and what a `lut` effect's `file` names. */
  path: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
});
export type SavedLut = z.infer<typeof SavedLut>;

/** Whether a file's name says it is a LUT. */
export const isLutFileName = (name: string) => /\.(cube|3dl)$/i.test(name);
