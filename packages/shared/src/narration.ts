import { z } from "zod/v3";

export const NarrationId = z.string().min(1).max(160).refine(id => /^[a-zA-Z0-9_-]+$/.test(id), "Choose an ID from ElevenLabs.");
const amount = z.number().finite().min(0).max(1);
export const NarrationOptions = z.object({
  list: z.enum(["voices", "models", "dictionaries"]),
  cursor: z.string().min(1).max(2048).optional().describe("The nextCursor from the same list"),
}).strict();

export const NarrationRequest = z.object({
  text: z.string().trim().min(1).max(40000),
  name: z.string().trim().min(1).max(180).optional().describe("Take name without the version suffix"),
  voiceId: NarrationId.optional().describe("Omit to use the editor’s chosen voice"),
  modelId: NarrationId.optional().describe("Omit to use the editor’s chosen speech model"),
  voiceSettings: z.object({
    stability: amount.optional(), similarityBoost: amount.optional(), style: amount.optional(),
    speakerBoost: z.boolean().optional(), speed: z.number().finite().min(0.7).max(1.2).optional(),
  }).strict().optional(),
  pronunciationDictionaries: z.array(z.object({
    id: NarrationId, version: NarrationId.describe("A version ID or latest, resolved when the take is made"),
  }).strict()).max(3).optional().describe("Applied in order"),
}).strict();
export type NarrationRequest = z.infer<typeof NarrationRequest>;
export type NarrationOptions = z.infer<typeof NarrationOptions>;

export interface NarrationPage {
  items: { id: string; name: string; latestVersion?: string }[];
  nextCursor?: string;
}
export interface NarrationConnection {
  connected: boolean;
  voiceId?: string;
  modelId?: string;
  allowExternal?: boolean;
  revision?: string;
}
