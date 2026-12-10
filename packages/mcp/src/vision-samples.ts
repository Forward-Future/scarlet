import { SOURCE_AUDIO_IN_RESULT, WATCH_SLOWEST } from "@scarlet/shared";
import { z } from "zod/v3";
import { text, type ToolResult } from "./tool-result.js";
import type { HelperDelivery } from "./inspection-tools.js";

const pageSize = 12;
export const sampleSpeed = z.number().int().min(1).max(WATCH_SLOWEST).optional().describe("Increase picture density for a closer look. Sound plays at normal speed.");
export const sampleOptions = {
  fps: z.union([z.literal("source"), z.number().min(0.125).max(240)]).optional()
    .describe("Pictures per second, or source for the recording or edit's own frame rate. Sound stays in sync."),
};
export const samplesDescription = "Review timestamped pictures and matching sound. Checks up to two seconds default to the source rate (30 fps if unknown). Leave fps unset for a sparse overview of longer checks. For cuts, transitions, graphics and lip sync, inspect short windows at fps 'source'. Each page covers up to 12 pictures and eight seconds. Continue with nextFrom, keeping the same end and fps. Times are sample positions. Motion between them is unverified.";

type SampleRequest = {
  from: number; to: number; slow?: number; fps?: z.infer<typeof sampleOptions.fps>;
  sourceFps?: number; checkDuration: number;
};

/** Anchor native samples to frame numbers, including a frame already on screen at a partial start. */
export function samplePage({ from, to, fps, sourceFps, checkDuration, slow = 1 }: SampleRequest) {
  const requested = fps ?? (checkDuration <= 2 ? "source" : slow);
  const rate = requested === "source" ? sourceFps || 30 : requested;
  const native = sourceFps && rate >= sourceFps ? sourceFps : undefined;
  const first = native ? Math.floor(from * native + 1e-7) : 0;
  const time = (i: number) => native ? (first + i) / native : from + i / rate;
  const limit = Math.min(from + SOURCE_AUDIO_IN_RESULT, time(pageSize));
  const until = limit < to - 1e-8 ? limit : to;
  const times = [from];
  for (let i = 1; i < pageSize && time(i) < until - 1e-8; i++) times.push(time(i));
  return { until, times, fps: native ?? rate, sourceFps };
}

/** Decode at most three stills at once, preserving presentation order. */
export async function sampleFrames(times: number[], read: (t: number, index: number) => Promise<string>): Promise<ToolResult> {
  const content: ToolResult["content"] = [];
  for (let i = 0; i < times.length; i += 3) {
    const batch = times.slice(i, i + 3);
    const frames = await Promise.all(batch.map((t, j) => read(t, i + j)));
    for (const [j, data] of frames.entries()) {
      if (!data) throw new Error(`No frame at ${batch[j]} s.`);
      content.push({ type: "text", text: `Frame at ${batch[j]} s` }, { type: "image", mimeType: "image/jpeg", data });
    }
  }
  return { content };
}

/** Keep pictures and sound on one clock and one receipt. Never confirm playback of an MP4. */
export async function visionSamples(
  target: Pick<HelperDelivery, "mediaId" | "version" | "learnSessionId" | "learnVideoId">,
  request: SampleRequest,
  pictures: (times: number[], until: number) => Promise<ToolResult>,
  sound: (to: number) => Promise<string | undefined>,
  record: (clip: HelperDelivery) => Promise<void>,
): Promise<ToolResult> {
  const { from, to: end, slow = 1 } = request;
  if (end <= from) return text("Choose a stretch that ends after it starts.");
  const { until: to, times, fps, sourceFps } = samplePage(request);
  const result = await pictures(times, to);
  if (!result.content.some(b => b.type === "image" && b.data)) return result;
  const wav = await sound(to);
  const page = { ...target, from, to, slow, frames: true, video: false, audio: !!wav };
  await record(page);
  return { content: [
    { type: "text", text: JSON.stringify({ ...page, fps, sourceFps: sourceFps ?? null, ...(to < end && { nextFrom: to }) }) },
    ...result.content,
    ...(wav ? [{ type: "audio" as const, mimeType: "audio/wav", data: wav }] : []),
  ] };
}
