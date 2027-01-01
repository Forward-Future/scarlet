/**
 * Which full preview an opening project has, asked for along with the project. The player needs it as soon as it is on
 * screen, but a request made then waits behind all the others an opened project makes: 153 ms at the median and 378 at
 * p90, in six days of the installed app's log to 2026-12-16.
 *
 * It is the player's own request, sent sooner. The answer is used once, for the cut and the computer it is about, and
 * only while nothing newer is known. Otherwise the player asks, as it always did.
 */
import type { WsEvent } from "@scarlet/shared";
import type { ScarletApi } from "../lib/api";

export type Previews = Awaited<ReturnType<ScarletApi["renders"]>>;
export type PreviewRole = "store" | "cache";

/** The player is on screen well before this. An older answer is asked for again. */
export const PREVIEW_FRESH_MS = 10_000;

let generation = 0;
let asked: {
  client: ScarletApi;
  projectId: string;
  at: number;
  answer: Promise<Previews | undefined>;
  used: Set<PreviewRole>;
} | undefined;

export function previewGeneration(): number {
  return generation;
}

export function askForPreviews(client: ScarletApi, projectId: string): void {
  asked = {
    client,
    projectId,
    at: performance.now(),
    answer: client.renders(projectId, { kind: "full", version: "head" }).catch(() => undefined),
    used: new Set(),
  };
}

export function seedPreviews(
  client: ScarletApi,
  projectId: string,
  answer: Promise<Previews | undefined>,
  usedRole: PreviewRole,
  expectedGeneration?: number,
): void {
  if (expectedGeneration !== undefined && expectedGeneration !== generation) return;
  asked = {
    client,
    projectId,
    at: performance.now(),
    answer: answer.catch(() => undefined),
    used: new Set([usedRole]),
  };
}

export function hasPreviews(client: ScarletApi, projectId: string, role: PreviewRole = "cache"): boolean {
  return Boolean(asked && asked.client === client && asked.projectId === projectId &&
    !asked.used.has(role) && performance.now() - asked.at <= PREVIEW_FRESH_MS);
}

export function forgetPreviews(): void {
  asked = undefined;
  generation++;
}

function invalidatesPreviews(ev: WsEvent): boolean {
  if (ev.type === "render.settings.updated") return true;
  if (!("projectId" in ev)) return false;
  return ev.type === "render.updated" ? ev.render.kind === "full" : ev.type === "media.updated" || ev.type === "media.removed";
}

/** Drop the answer when `ev` may say something newer: about a full preview, or what one is made from. */
export function noticePreviews(ev: WsEvent): void {
  if (!invalidatesPreviews(ev)) return;
  if (asked && (ev.type === "render.settings.updated" || ("projectId" in ev && ev.projectId === asked.projectId))) {
    forgetPreviews();
    return;
  }
  generation++;
}

/** The answer, once per role, for the cut `context` names (`fullRenderContext`). Nothing when the engine has to be asked. */
export async function takePreviews(
  client: ScarletApi,
  projectId: string,
  context: string,
  role: PreviewRole = "cache",
  shouldConsume?: () => boolean,
): Promise<Previews | undefined> {
  const early = asked;
  if (!early || early.client !== client || early.projectId !== projectId || early.used.has(role) || performance.now() - early.at > PREVIEW_FRESH_MS) return;
  const answer = await early.answer;
  // Something else on the page may show another cut and ask first. The answer stays for the one it is about.
  if (asked !== early || early.used.has(role) || answer?.fullRenderKeys?.context !== context || (shouldConsume && !shouldConsume())) return;
  early.used.add(role);
  if (early.used.has("store") && early.used.has("cache")) asked = undefined;
  return answer;
}
