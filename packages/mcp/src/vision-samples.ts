import { SOURCE_AUDIO_IN_RESULT } from "@scarlet/shared";
import { text, type ToolResult } from "./tool-result.js";
import type { HelperDelivery } from "./inspection-tools.js";

export const samplesDescription = "Review timestamped frames with matching sound. A page covers up to eight seconds. Repeat with from set to nextFrom until it is absent. Slow increases picture density and omits sound. Motion between frames is unverified.";

/** Keep pictures and sound on one clock and one receipt. Never confirm playback of an MP4. */
export async function visionSamples(
  target: Pick<HelperDelivery, "mediaId" | "version" | "learnSessionId" | "learnVideoId">,
  from: number, end: number, slow: number,
  pictures: (to: number, count: number) => Promise<ToolResult>,
  sound: (to: number) => Promise<string | undefined>,
  record: (clip: HelperDelivery) => Promise<void>,
): Promise<ToolResult> {
  if (end <= from) return text("Choose a stretch that ends after it starts.");
  const to = Math.min(end, from + SOURCE_AUDIO_IN_RESULT / slow);
  const count = Math.min(12, Math.max(2, Math.ceil((to - from) * slow) + 1));
  const result = await pictures(to, count);
  if (!result.content.some(b => b.type === "image" && b.data)) return result;
  const wav = slow === 1 ? await sound(to) : undefined;
  const page = { ...target, from, to, slow, frames: true, video: false, audio: !!wav };
  await record(page);
  return { content: [
    { type: "text", text: JSON.stringify({ ...page, ...(to < end && { nextFrom: to }) }) },
    ...result.content,
    ...(wav ? [{ type: "audio" as const, mimeType: "audio/wav", data: wav }] : []),
  ] };
}
